"use client";

import { FEES } from "@zyo/shared";
import { fmtHalfWidth } from "@/lib/math";
import { reasonPlain, reasonText } from "@/lib/gate";
import { acknowledgmentText, DISCLOSURE_TEXT, type ForecastDisclosureId } from "@/lib/forecast";
import { rungPlain } from "@/lib/keeper";
import { KEEPER_GRANT_EXPIRY_DAYS, type PlannedCall } from "@/lib/plan";
import { CBZEC_SIZING_MARGIN_BPS } from "@/lib/cbzec";
import { bindingPlain, hfText, needsHfAcknowledgment, SHELTERED_MARK, type ReviewDerivation, type WizardState } from "@/lib/wizard";
import { fmtAmount, fmtPct, fmtSignedPct, fmtUsd, fmtUsd0 } from "@/lib/format";
import Disclosures from "@/components/Disclosures";
import Chip from "@/components/Chip";
import { useMode } from "@/lib/mode";

export default function ReviewStep({ state, d, calls, marketSource, onAcknowledge, grantWontProtect }: { state: WizardState; d: ReviewDerivation; calls: PlannedCall[]; marketSource: "live" | "snapshot"; onAcknowledge?: (v: boolean) => void; grantWontProtect?: string | null }) {
  const y = d.yieldPlan;
  const { mode } = useMode();
  const strategyKind = state.strategy?.kind ?? "hold";
  const ack = acknowledgmentText({ strategy: strategyKind, collateral: d.asset.symbol, cell: d.cell, borrowAprPct: d.borrowAprPct, drawdownToLiquidationPct: d.loan.liquidationDropPct });
  const disclosureIds: ForecastDisclosureId[] = d.cell?.disclosures.length ? d.cell.disclosures : ["forecast_not_advice", "borrow_rate_moves", "liquidation_at_chosen_hf"];

  // Reduction 2: a live grant that covers this open is planned as not needed (required false, still encodable).
  const grantCall = calls.find((c) => c.kind === "grant");
  const grantKept = !!grantCall && grantCall.encodable && !grantCall.required;
  const txCount = calls.filter((c) => c.required && c.wallet === "transaction").length;
  const sigCount = calls.filter((c) => c.required && c.wallet === "signature").length;
  const keeperLine = !state.keeperProtection
    ? "off: nobody will reduce or close this for you"
    : grantWontProtect
      ? `not possible for this pool (${grantWontProtect}): it opens WITHOUT protection`
      : grantKept
        ? "your live permission is kept, not asked for again"
        : `on: one permission, ${KEEPER_GRANT_EXPIRY_DAYS} days, revocable`;
  const lpOpen = state.strategy?.kind === "lp" && d.verdict && d.lpParams;
  return (
    <div className="space-y-4" data-testid="review">
      <h2 className="text-[19px]">Review</h2>

      {d.problems.length > 0 && (
        <div className="note note-crit" role="alert" data-testid="review-problems">
          <ul className="list-disc pl-4">
            {d.problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </div>
      )}

      <div className="card divide-y divide-white/10">
        <Row k="Deposit" v={`${fmtAmount(d.amount, 8)} ${d.asset.symbol} ≈ ${fmtUsd(d.loan.collateralUsd)}`} />
        <Row k="Borrow" v={`${fmtUsd(d.loan.borrowUsdc)} USDC at ${fmtPct(d.borrowAprPct)}`} />
        {d.cushioned && <Row k="Sized" v="1% under the slider's stop, so a small price move does not refuse it" />}
        <Row k="Health factor" v={`${Number.isFinite(d.loan.entryHf) ? d.loan.entryHf.toFixed(2) : "∞"} · ${fmtPct(d.loan.ltvBps / 100, 2)} of collateral`} />
        <Row k="Liquidation" v={`${d.asset.symbol} at ${fmtUsd0(d.loan.liquidationPriceUsd)} (−${d.loan.liquidationDropPct.toFixed(1)}%)`} tone="crit" />
        {needsHfAcknowledgment(d.loan.entryHf) && !state.hfAcknowledged && <Row k="Under the Sheltered mark" v="not yet ticked on the Borrow step" tone="crit" />}
        <Row k="Keeper protection" v={keeperLine} tone={state.keeperProtection && !grantWontProtect ? "good" : "crit"} testId="review-keeper" />
        {d.recorded && <Row k="Keeper ladder" v={d.recorded.unreadable ? "may start lower: another loan could not be read" : `from your lowest loan, HF ${d.recorded.hf.toFixed(2)}`} tone="crit" testId="review-recorded" />}
        {lpOpen ? (
          <>
            <Row k="Pool" v={`${d.verdict!.pool.token0}/${d.verdict!.pool.token1} · ${d.verdict!.preset.toLowerCase()}`} />
            <Row
              k="Beats the borrow"
              v={d.gateOk ? `yes, on both models (${fmtSignedPct(d.verdict!.lpNetPct ?? NaN, 2)} / ${d.verdict!.mcLpNetPct === null ? "—" : fmtSignedPct(d.verdict!.mcLpNetPct, 2)})` : `no: ${reasonText(d.verdict!.reason)}`}
              tone={d.gateOk ? "good" : "crit"}
            />
            {y && <Row k="Net per year (model)" v={`${fmtUsd(y.totalUsd)} · ${fmtSignedPct(y.userNetPct, 2)}`} tone={y.totalUsd >= 0 ? "good" : "crit"} />}
          </>
        ) : state.strategy?.kind === "hold" ? (
          <>
            <Row k="USDC" v="held in your account" />
            <Row k="Net per year" v={`−${fmtUsd(d.holdCostUsdPerYear)}`} tone={d.holdCostUsdPerYear > 0 ? "crit" : "good"} />
          </>
        ) : state.strategy?.kind === "spot" ? (
          <>
            <Row k="USDC" v="held; swap it on the Spot page" />
            <Row k="Net per year" v={`−${fmtUsd(d.holdCostUsdPerYear)} until used`} tone={d.holdCostUsdPerYear > 0 ? "crit" : "good"} />
          </>
        ) : (
          <Row k="Strategy" v="not chosen" tone="crit" />
        )}
        {lpOpen && d.customWidth && <Row k="Custom width" v="the forecast priced the preset, not your band" tone="crit" />}
      </div>

      {d.recorded && (
        <p className="note note-crit text-[13px]" data-testid="review-recorded-note">
          {d.recorded.text}
        </p>
      )}

      <div data-testid="forecast-acknowledgment">
        <label className="note flex cursor-pointer items-start gap-2.5 text-[13.5px] text-oil-ink">
          <input type="checkbox" className="mt-1 accent-brass" checked={state.acknowledged} onChange={(e) => onAcknowledge?.(e.target.checked)} data-testid="forecast-ack" />
          <span data-testid="forecast-ack-text">{ack}</span>
        </label>
      </div>

      <p className="text-[13px] text-oil-ink2" data-testid="risk-summary">
        You can lose money: the price can fall and liquidate the position, and the forecast can be wrong.{" "}
        You will sign {txCount} transaction{txCount === 1 ? "" : "s"} and {sigCount} signature{sigCount === 1 ? "" : "s"}.
      </p>

      <Disclosures scope="review" title="Risks" />

      <details className="text-[13px] text-oil-ink2">
        <summary className="chev cursor-pointer">Details</summary>
        <div className="mt-2 space-y-3">
          <p>Every number is computed from the venue read ({marketSource === "live" ? "live" : "snapshot"}) and the forecast.</p>
          <div className="card divide-y divide-white/10">
            <Sec>Loan</Sec>
            {state.collateral === "cbZEC" ? (
              <Row k="LLTV (liquidation loan-to-value), Morpho cbZEC/USDC market, read" v={fmtPct(d.liquidationThresholdBps / 100, 1)} />
            ) : (
              <Row k="Liquidation threshold (Aave, read)" v={fmtPct(d.liquidationThresholdBps / 100, 0)} />
            )}
            <Row k="Health factor at entry" v={`${Number.isFinite(d.loan.entryHf) ? d.loan.entryHf.toFixed(2) : "∞"} (floor ${d.bounds.floor.toFixed(2)}; lowest offered ${hfText(d.bounds.minHf)}, ${bindingPlain(d.bounds.binding, d.bounds.floor)})`} />
            <Row k="Setting" v={`${fmtPct(d.loan.ltvBps / 100, 2)} loan-to-value (LTV)`} />
            <Row k="Borrow" v={`${fmtUsd(d.loan.borrowUsdc)} USDC at ${fmtPct(d.borrowAprPct)} variable (${fmtUsd(d.loan.borrowCostUsdPerYear)}/yr today)`} />
            {d.cushioned && (
              <Row k="Sized under the stop" v={`1% under the most ${bindingPlain(d.bounds.binding, d.bounds.floor)} allows, as Aave's own app does with a maximum borrow, so a small price move between now and the block does not refuse it`} />
            )}
            {d.borrowAtomic !== undefined && (
              <Row k="Sized for the chain" v={`${d.borrowAtomic} USDC base units, never more than ${(100 - Number(CBZEC_SIZING_MARGIN_BPS) / 100).toFixed(1)}% of what the registry's floor allows, rounded as the venue rounds${d.hfAfter !== undefined ? `; the whole cbZEC position opens at a health factor of ${d.hfAfter.toFixed(3)}` : ""}`} />
            )}
            {needsHfAcknowledgment(d.loan.entryHf) && (
              <Row k="Under the Sheltered mark" v={`${d.loan.entryHf.toFixed(2)} is under ${SHELTERED_MARK.hf.toFixed(2)}; ${state.hfAcknowledged ? "ticked on the Borrow step" : "not yet ticked on the Borrow step"}`} tone={state.hfAcknowledged ? undefined : "crit"} />
            )}
            {(d.recorded && !d.recorded.unreadable ? d.recorded.rungs : d.loan.rungs).map(({ rung, priceUsd, dropPct }) => (
              <Row
                key={rung.id}
                k={`${rung.label} rung (HF < ${rung.hf.toFixed(2)})${d.recorded && !d.recorded.unreadable ? ", from your lowest loan" : ""}`}
                v={
                  `${d.asset.symbol} at ${fmtUsd0(priceUsd)} (−${dropPct.toFixed(1)}%) → ${rungPlain(rung, d.asset.symbol)}` +
                  (rung.action === "notify" ? " (a message, not a transaction)" : state.keeperProtection ? " (needs the keeper permission, while it is live)" : " (nobody can do this for you: no keeper permission)")
                }
                tone={rung.action !== "notify" && !state.keeperProtection ? "crit" : undefined}
              />
            ))}
            <Row
              k="Keeper permission"
              v={
                !state.keeperProtection
                  ? "not included: nobody will reduce or close this position for you; you would have to act yourself"
                  : grantWontProtect
                    ? `not possible for this pool (${grantWontProtect}): the position opens WITHOUT keeper protection`
                    : grantKept
                      ? "your live permission is kept, not asked for again: StrategyRouter.unwind only, its own per-day budgets (each at least what your loan after this open needs) and its own expiry (more than a week left), revocable at any time"
                      : `included: StrategyRouter.unwind only, per-day token budgets, expires in ${KEEPER_GRANT_EXPIRY_DAYS} days unless renewed, revocable at any time`
              }
              tone={state.keeperProtection && !grantWontProtect ? "good" : "crit"}
            />

            <Sec>Strategy</Sec>
            {lpOpen ? (
              <>
                <Row k="Pool" v={`${d.verdict!.pool.token0}/${d.verdict!.pool.token1} · ${d.verdict!.pool.dex.replace("_", " ").toLowerCase()} · via Snuggle engine`} />
                <Row k="Range" v={`${d.verdict!.preset.toLowerCase()} · ${fmtHalfWidth(d.lpParams!.rangeWidthBps)} (${d.lpParams!.rangeWidthBps} bps total span) · rebalance delay ${d.lpParams!.rebalanceDelayHours}h · auto-compound ${d.lpParams!.autoCompoundEnabled ? "on" : "off"}`} />
                {d.customWidth && <Row k="Custom width" v={`the model priced ${fmtHalfWidth(d.verdict!.rangeWidthBps)}; your ${fmtHalfWidth(d.lpParams!.rangeWidthBps)} band has a different impermanent-loss drag that is not priced`} tone="crit" />}
                <Row k="Price tolerance" v={`±${(state.bandToleranceBps / 100).toFixed(2)}%: the deposit refuses if the pool price has moved further since the quote`} />
                <Row
                  k="Forecast against the borrow (two models)"
                  v={
                    d.gateOk
                      ? `beats it on both: LP net ${fmtSignedPct(d.verdict!.lpNetPct ?? NaN, 2)} and the stricter model's ${d.verdict!.mcLpNetPct === null ? "—" : fmtSignedPct(d.verdict!.mcLpNetPct, 2)}, both above borrow ${fmtPct(d.verdict!.borrowAprPct ?? NaN)}`
                      : `does not beat it: ${reasonText(d.verdict!.reason)}. ${reasonPlain(d.verdict!.reason)}`
                  }
                  tone={d.gateOk ? "good" : "crit"}
                />
                {d.cell?.modelGapPts !== null && d.cell?.modelGapPts !== undefined && (
                  <Row k="Gap between the two models" v={`${d.cell.modelGapPts.toFixed(2)} points: the closed form is the optimistic one`} tone={Math.abs(d.cell.modelGapPts) > 1 ? "crit" : undefined} />
                )}
                {d.cell?.borrowAprAfterPct !== null && d.cell?.borrowAprAfterPct !== undefined && (
                  <Row k="Borrow rate after this borrow" v={`${fmtPct(d.cell.borrowAprAfterPct)} (today's ${fmtPct(d.cell.borrowAprNowPct ?? NaN)} moved by this borrow)`} />
                )}
                {y && (
                  <>
                    <Row k="Gross AERO emissions on deployed USDC (model)" v={`${fmtUsd(y.grossEmissionsUsd)}/yr (${fmtPct(d.verdict!.emissionsGrossPct ?? NaN, 2)})`} />
                    <Row k="Engine fee" v={`−${fmtUsd(y.engineFeeUsd)}/yr`} />
                    <Row k={`Oilskin performance fee (${FEES.performanceBps / 100}% of realised)`} v={`−${fmtUsd(y.oilskinFeeUsd)}/yr`} />
                    <Row k="Realised after IL-shrunk base" v={`${fmtUsd(y.realizedEmissionsUsd)}/yr (${fmtPct(d.verdict!.emissionsRealizedPct ?? NaN, 2)})`} />
                    <Row k={`IL + rebalance drag (σ ${d.verdict!.sigma?.toFixed(2) ?? "—"})`} v={`${fmtUsd(y.dragUsd)}/yr (${fmtSignedPct(d.verdict!.dragPct ?? NaN, 2)})`} />
                    <Row k="LP net (published closed form)" v={`${fmtUsd(y.lpNetUsd)}/yr (${fmtSignedPct(y.lpNetPct, 2)})`} tone={y.lpNetUsd >= 0 ? "good" : "crit"} />
                    <Row
                      k="LP net (Monte-Carlo form, also charges time out of range)"
                      v={d.verdict!.mcLpNetPct === null ? "not calibrated for this pool at this width: the closed form stands alone and unchecked" : fmtSignedPct(d.verdict!.mcLpNetPct, 2)}
                      tone={d.verdict!.mcLpNetPct === null ? "crit" : d.verdict!.mcLpNetPct >= 0 ? "good" : "crit"}
                    />
                    <Row k="Borrow cost" v={`−${fmtUsd(y.borrowCostUsd)}/yr`} />
                    <Row k={`Supply interest on your ${d.asset.symbol} (${fmtPct(d.supplyAprPct, 3)})`} v={`${fmtUsd(y.supplyInterestUsd)}/yr`} />
                    <Row k="Net per year (model)" v={`${fmtUsd(y.totalUsd)} · ${fmtSignedPct(y.userNetPct, 2)} on your ${d.asset.symbol}`} tone={y.totalUsd >= 0 ? "good" : "crit"} />
                  </>
                )}
              </>
            ) : state.strategy?.kind === "hold" ? (
              <>
                <Row k="Hold" v="Borrowed USDC stays in your Oilskin account. Nothing deployed, no LP (liquidity provision) risk." />
                <Row k="Borrow cost" v={`−${fmtUsd(d.loan.borrowCostUsdPerYear)}/yr at ${fmtPct(d.borrowAprPct)}`} />
                <Row k={`Supply interest on your ${d.asset.symbol} (${fmtPct(d.supplyAprPct, 3)})`} v={`${fmtUsd(d.loan.collateralUsd * d.supplyAprPct / 100)}/yr`} />
                <Row k="Net carry per year" v={`−${fmtUsd(d.holdCostUsdPerYear)}`} tone={d.holdCostUsdPerYear > 0 ? "crit" : "good"} />
              </>
            ) : state.strategy?.kind === "spot" ? (
              <>
                <Row k="Spot" v="Borrowed USDC stays in your account; place the CoW order from the Spot page afterwards (separate signature)." />
                <Row k="Net carry per year" v={`−${fmtUsd(d.holdCostUsdPerYear)} until the USDC is used`} tone={d.holdCostUsdPerYear > 0 ? "crit" : "good"} />
              </>
            ) : (
              <Row k="Strategy" v="not chosen" tone="crit" />
            )}
          </div>

          <ul className="space-y-1.5" data-testid="forecast-disclosures">
            {disclosureIds.map((id) => (
              <li key={id} data-disclosure={id}>
                {DISCLOSURE_TEXT[id]}
              </li>
            ))}
          </ul>

          <div className="card p-4" data-testid="planned-calls">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-[14px]">Exactly what you will sign</h3>
              <Chip kind="mute">
                {txCount} transaction{txCount === 1 ? "" : "s"} · {sigCount} signature
              </Chip>
            </div>
            <ol className="mt-3 space-y-3">
              {calls.map((c) => (
                <li key={c.step} className={`rounded-xl border border-oil-line bg-oil-bg2 p-3.5 ${c.required ? "" : "opacity-55"}`} data-testid={`call-${c.kind}`}>
                  <div className="flex flex-wrap items-center gap-2 text-[13.5px] font-semibold">
                    <span className="grid h-6 w-6 place-items-center rounded-full bg-brass text-[12px] text-brass-on">{c.step}</span>
                    {c.title}
                    <Chip kind="mute">{c.wallet === "signature" ? "signature · free" : "transaction · network fee"}</Chip>
                    {!c.required && <Chip kind="mute">already done</Chip>}
                    {c.required && !c.encodable && <Chip kind="warn">needs a live deployment</Chip>}
                  </div>
                  <p className="mt-1.5 text-[13.5px] leading-relaxed text-oil-ink">{c.plain}</p>
                  {mode === "advanced" && (
                    <>
                      <div className="mono mt-2 text-oil-ink3">
                        to: {c.toLabel} · {c.functionName}
                      </div>
                      <dl className="mono mt-1.5 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-oil-ink2">
                        {c.args.map((a) => (
                          <div key={a.name} className="contents">
                            <dt className="text-oil-ink3">{a.name}</dt>
                            <dd>{a.value}</dd>
                          </div>
                        ))}
                      </dl>
                      <p className="mt-2 text-[12.5px] text-oil-ink2">{c.note}</p>
                    </>
                  )}
                </li>
              ))}
            </ol>
          </div>
        </div>
      </details>
    </div>
  );
}

function Sec({ children }: { children: string }) {
  return <div className="px-4 pb-1 pt-3 text-[11.5px] font-bold uppercase tracking-wider text-oil-ink3">{children}</div>;
}

function Row({ k, v, tone, testId }: { k: string; v: string; tone?: "good" | "crit"; testId?: string }) {
  return (
    <div className="flex items-start justify-between gap-6 px-4 py-2.5 text-[13.5px]" data-testid={testId}>
      <span className="flex-none text-oil-ink2">{k}</span>
      <span className={`num text-right ${tone === "good" ? "text-status-good" : tone === "crit" ? "text-status-crit" : "text-oil-ink"}`}>{v}</span>
    </div>
  );
}
