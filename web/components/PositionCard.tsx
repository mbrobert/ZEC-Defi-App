"use client";

import { useState } from "react";
import { FEES, feeBreakdown, shouldClaim } from "@zyo/shared";
import { fmtHalfWidth } from "@/lib/math";
import type { PositionView } from "@/lib/positions";
import { earlyPenaltyWhen } from "@/lib/plan";
import { fmtAgo, fmtUsd } from "@/lib/format";
import Chip from "./Chip";
import { MagicCard } from "./magicui/MagicCard";
import { TokenPair } from "./TokenMark";

/**
 * One LP position. Yield breakdown: gross accrued → engine's cut is already
 * netted by the engine before payout → Oilskin performance fee (FEES) →
 * net claimable. All derived, nothing typed.
 */
export default function PositionCard({
  p,
  onClaim,
  onUnwind,
  busy,
  advanced = false,
}: {
  p: PositionView;
  onClaim: (p: PositionView) => void;
  onUnwind: (p: PositionView) => void;
  busy?: boolean;
  /** Advanced mode: raw position data from the engine. */
  advanced?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const pool = p.pool;
  const gross = p.accruedRewardsUsd ?? 0;
  const fees = feeBreakdown(gross);
  const claim = shouldClaim(gross, 0.05, p.daysSinceFirstAccrual ?? 0);
  const pair = pool ? `${pool.token0}/${pool.token1}` : p.poolId;
  const netPct = p.entryUsdc && p.valueUsd ? ((p.valueUsd + fees.net - p.entryUsdc) / p.entryUsdc) * 100 : undefined;

  return (
    <MagicCard rounded="rounded-card" surface="#1A2116" line="#333C2A" size={260} className="mb-3.5 shadow-card" testId="position-card">
      <button className="flex w-full flex-wrap items-center gap-x-3.5 gap-y-2.5 px-4 py-3.5 text-left hover:bg-white/[.015] sm:px-5 sm:py-4" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <TokenPair a={pool?.token0 ?? "?"} b={pool?.token1} />
        <div className="min-w-0 flex-1 basis-[180px]">
          <div className="flex flex-wrap items-center gap-2 text-[15px] font-semibold">
            {pair}
            {p.inRange === true && <Chip kind="good">In range</Chip>}
            {p.inRange === false && <Chip kind="warn">Out of range</Chip>}
            {p.inRange === undefined && <Chip kind="mute">Range ?</Chip>}
            {p.source === "cache" && <Chip kind="info">indexer cache</Chip>}
            {p.source === "demo" && <Chip kind="mute">demo</Chip>}
          </div>
          <div className="mt-0.5 text-[12.5px] text-oil-ink3">{p.openedAt ? `opened ${fmtAgo(p.openedAt)}` : ""}</div>
        </div>
        <div className="order-3 flex w-full gap-5 sm:order-none sm:w-auto sm:gap-8">
          <Num label="Value" v={p.valueUsd !== undefined ? fmtUsd(p.valueUsd) : "—"} />
          <Num label="Since entry" v={netPct !== undefined ? `${netPct >= 0 ? "+" : ""}${netPct.toFixed(2)}%` : "—"} tone={netPct === undefined ? undefined : netPct >= 0 ? "good" : "crit"} />
          <Num label="Claimable" v={fmtUsd(fees.net)} />
        </div>
        <span className="ml-auto text-[12px] text-oil-ink3 sm:ml-0">
          Details <span aria-hidden>{open ? "▴" : "▾"}</span>
        </span>
      </button>
      <div className="flex flex-wrap gap-2.5 px-4 pb-3.5 sm:px-5">
        <button className="btn-brass" disabled={busy || gross <= 0} onClick={() => onClaim(p)} data-testid="claim-btn">
          Claim
        </button>
        <button className="btn-ghost" disabled={busy} onClick={() => onUnwind(p)} data-testid="unwind-btn">
          Close
        </button>
      </div>
      {open && (
        <div className="border-t border-white/10 bg-oil-bg2 px-4 py-4 sm:px-5">
          <div className="flex flex-wrap gap-8">
            <div className="grid min-w-[260px] flex-1 grid-cols-[1fr_auto] gap-y-1.5 text-[13.5px]">
              <span className="text-oil-ink2">AERO rewards accrued</span>
              <span className="num text-right font-semibold">{fmtUsd(fees.gross)}</span>
              <span className="text-oil-ink2">Oilskin performance fee ({FEES.performanceBps / 100}% of realised)</span>
              <span className="num text-right font-semibold text-oil-ink3">−{fmtUsd(fees.performanceFee)}</span>
              <span className="mt-1 border-t border-oil-line pt-2 font-semibold text-oil-ink">Claimable</span>
              <span className="num mt-1 border-t border-oil-line pt-2 text-right font-semibold">{fmtUsd(fees.net)}</span>
            </div>
            <div className="min-w-[220px] flex-1 text-[13px] text-oil-ink2">
              {p.entryUsdc !== undefined && (
                <div>
                  Entered with <b className="num text-oil-ink">{fmtUsd(p.entryUsdc)} USDC</b>.
                </div>
              )}
              <div className="mt-1.5">
                {p.venue === "direct"
                  ? `Held directly on Aerodrome Slipstream (no engine fee), ${p.staked ? "staked in a gauge Aerodrome switched off on 2026-10-22, so it earns no AERO and no trading fees" : "NOT staked: it earns trading fees, no AERO"}. The range does not move on its own.`
                  : pool?.dex === "AERODROME"
                    ? "This pool’s Aerodrome gauge was switched off on 2026-10-22: while staked there it earns neither AERO nor trading fees. The engine keeps 15% of anything it harvests."
                    : "Held through the engine: it earns trading fees and no AERO. The engine keeps 15% of anything it harvests."}
              </div>
              {p.earlyPenalty === "unread" && (
                <div className="mt-1.5 text-oil-ink3" data-testid="early-penalty">
                  Aero&rsquo;s early-unstake penalty could not be read just now: unstaking may forfeit some or all of the AERO earned so far.
                </div>
              )}
              {p.earlyPenalty && p.earlyPenalty !== "unread" && p.earlyPenalty.bps > 0 && (
                <div className="mt-1.5 text-oil-ink3" data-testid="early-penalty">
                  Unstaking {earlyPenaltyWhen(p.earlyPenalty)} forfeits {p.earlyPenalty.bps >= 10_000 ? "all" : `${(p.earlyPenalty.bps / 100).toFixed(2)}%`} of the AERO earned so far.
                </div>
              )}
              <div className="mt-1.5 text-oil-ink3">Claim: {claim.claim ? "worth claiming" : claim.reason === "below-floor" ? "below the claim floor" : claim.reason === "gas-too-high" ? "gas would eat too much" : "wait"}. {p.autoCompound ? "Auto-compound is on." : "Auto-compound is off."}</div>
            </div>
          </div>
          {advanced && (
            <dl className="mono mt-4 grid grid-cols-[auto_1fr] gap-x-4 gap-y-0.5 border-t border-white/10 pt-3 text-oil-ink2" data-testid="raw-position">
              <dt className="text-oil-ink3">engine position id</dt>
              <dd>{p.positionId !== undefined ? String(p.positionId) : "—"}</dd>
              <dt className="text-oil-ink3">engine pool id</dt>
              <dd>{p.enginePoolId ?? "—"}</dd>
              <dt className="text-oil-ink3">pool contract</dt>
              <dd>{p.pool?.poolAddress ?? "—"}</dd>
              <dt className="text-oil-ink3">ticks (lower / current / upper)</dt>
              <dd>
                {p.tickLower ?? "—"} / {p.tick ?? "—"} / {p.tickUpper ?? "—"}
              </dd>
              <dt className="text-oil-ink3">width · delay · auto-compound</dt>
              <dd>
                {p.rangeWidthBps ?? "—"} bps · {p.rebalanceDelayHours ?? "—"} h · {p.autoCompound === undefined ? "—" : p.autoCompound ? "on" : "off"}
              </dd>
              <dt className="text-oil-ink3">rebalances · lifetime AERO</dt>
              <dd>
                {p.totalRebalances ?? "—"} · {p.cumulativeRewardsAero !== undefined ? `${p.cumulativeRewardsAero.toFixed(4)} AERO` : "—"}
              </dd>
              <dt className="text-oil-ink3">sources</dt>
              <dd>
                row {p.source} · USD detail {p.detailSource}
              </dd>
            </dl>
          )}
        </div>
      )}
    </MagicCard>
  );
}

function Num({ label, v, tone }: { label: string; v: string; tone?: "good" | "crit" }) {
  return (
    <div>
      <div className="text-[11.5px] text-oil-ink3">{label}</div>
      <div className={`num mt-px text-[15.5px] font-semibold ${tone === "good" ? "text-status-good" : tone === "crit" ? "text-status-crit" : ""}`}>{v}</div>
    </div>
  );
}
