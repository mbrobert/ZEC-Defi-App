"use client";

import { HF_LADDER } from "@zyo/shared";
import { fmtPct, fmtUsd } from "@/lib/format";
import { hfBand } from "@/lib/math";
import { grantRemaining, type SolanaPosition } from "@/lib/solana/reads";
import type { SolanaBorrowView } from "@/lib/solana/yield";
import { fromUnits } from "@/lib/solana/plan";
import { explorerAccount } from "@/lib/solana/env";
import { canSignWithView } from "@/lib/solana/sign-gate";
import { solanaRungPlain } from "@/components/solana/wizard/HfStep";
import { MagicCard } from "@/components/magicui/MagicCard";
import Chip from "@/components/Chip";

/**
 * The connected wallet's position: collateral, debt, the health factor recomputed from the yield service's live read
 * of Kamino (ZEC price and liquidation threshold), the price at which liquidation begins, the ladder the keeper runs
 * today, the grant's state, and the two things only the owner can do — close everything, revoke the keeper. A view
 * that is not live (the demo snapshot, an unavailable read) prices nothing: this card only ever shows a real loan,
 * so its health factor reads "unreadable" rather than a number from another day (RT-20261127-50). Nor does a live view
 * the service flagged stale or one older than the sign gate's window (RT-20261127-19): react-query keeps the last view
 * on screen while a tab sits in the background, so its age is measured on a clock read at render, not on `nowS`.
 */
export default function SolanaPositionCard({ position, view, nowS, onClose, onRevoke, busy, resize }: { position: SolanaPosition; view: SolanaBorrowView; nowS: number; onClose: () => void; onRevoke: () => void; busy: boolean; resize?: { sentence: string; onResize: () => void; keeperMaySell: boolean; onKeeperMaySell?: (v: boolean) => void } | null }) {
  const p = position;
  const collateralZec = fromUnits(p.collateralZecUnits, 8);
  const debtUsdc = fromUnits(p.debtUsdcUnits, 6);
  const idleUsdc = fromUnits(p.accountUsdc.amount, 6);
  // RT-20261203-11: the ZEC the program account already holds, which the Close moves home. The card used to hide it,
  // so a Close that had not moved it yet (or a leftover from an earlier move) was invisible.
  const idleZec = fromUnits(p.accountZec.amount, 8);
  const live = canSignWithView(view, "live", Date.now());
  const price = live ? view.zecPriceUsd : null;
  const lt = live ? view.liquidationThresholdBps : null;
  const hf = price !== null && lt !== null && debtUsdc > 0 ? (collateralZec * price * lt) / 10_000 / (debtUsdc * (view.usdcPriceUsd ?? 1)) : null;
  const liq = lt !== null && debtUsdc > 0 && collateralZec > 0 ? (debtUsdc * (view.usdcPriceUsd ?? 1)) / ((collateralZec * lt) / 10_000) : null;
  const band = hfBand(debtUsdc > 0 ? hf : null, HF_LADDER);
  const grant = p.grant && p.user ? grantRemaining(p.grant, p.user.grantEpoch, BigInt(nowS)) : null;
  return (
    <MagicCard rounded="rounded-card" surface="#1A2116" line="#333C2A" size={260} className="p-5 shadow-card" innerClassName="space-y-4" testId="sol-position">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-[15px] font-semibold">ZEC on Kamino, Solana</div>
          <a className="text-[12px] text-oil-ink3 underline" href={explorerAccount(p.account.toBase58())} target="_blank" rel="noreferrer">
            account {p.account.toBase58().slice(0, 8)}…
          </a>
        </div>
        {debtUsdc > 0 ? <Chip kind={band.kind}>{band.label}</Chip> : <Chip kind="mute">no debt</Chip>}
      </div>
      <dl className="grid grid-cols-2 gap-3 text-[13px] sm:grid-cols-4">
        <div>
          <dt className="text-oil-ink3">Collateral</dt>
          <dd className="num text-[15px]">{collateralZec.toLocaleString(undefined, { maximumFractionDigits: 4 })} ZEC</dd>
          <dd className="num text-[12px] text-oil-ink3">{price !== null ? `≈ ${fmtUsd(collateralZec * price)}` : ""}</dd>
          <dd className="num text-[12px] text-oil-ink3" data-testid="sol-idle-zec">
            {idleZec > 0 ? `${idleZec.toLocaleString(undefined, { maximumFractionDigits: 8 })} ZEC in the account` : ""}
          </dd>
        </div>
        <div>
          <dt className="text-oil-ink3">Debt</dt>
          <dd className="num text-[15px]">{fmtUsd(debtUsdc)} USDC</dd>
          <dd className="num text-[12px] text-oil-ink3">{idleUsdc > 0 ? `${fmtUsd(idleUsdc)} idle in the account` : ""}</dd>
        </div>
        <div>
          <dt className="text-oil-ink3">Health factor</dt>
          <dd className="num text-[15px]" data-testid="sol-hf">
            {hf === null ? (debtUsdc > 0 ? "unreadable" : "∞") : hf.toFixed(3)}
          </dd>
        </div>
        <div>
          <dt className="text-oil-ink3">Liquidation begins at</dt>
          <dd className="num text-[15px]">{liq !== null ? `${fmtUsd(liq)} / ZEC` : "—"}</dd>
          <dd className="num text-[12px] text-oil-ink3">{price !== null ? `ZEC ${fmtUsd(price)} now` : "the price could not be read just now"}</dd>
        </div>
      </dl>
      <div>
        {grant && p.grant ? (
          <p className="text-[13px] text-oil-ink2">
            Keeper {grant.live ? <Chip kind="good">live</Chip> : <Chip kind="warn">not live</Chip>} until {new Date(Number(p.grant.expiryTs) * 1000).toISOString().slice(0, 10)}{p.grant.sellZecPerPeriod === 0n ? " · repay-only: it may not sell your ZEC" : ""}.
          </p>
        ) : (
          <p className="text-[13px] text-oil-ink2">No keeper permission: you get a message only and act yourself.</p>
        )}
        <details className="mt-2 text-[12.5px] text-oil-ink2">
          <summary className="chev cursor-pointer">Details</summary>
          {grant && p.grant && <p className="mt-2">Left this period: {fmtUsd(fromUnits(grant.repayLeft, 6))} USDC to repay{p.grant.sellZecPerPeriod === 0n ? "" : `, ${fromUnits(grant.sellLeft, 8)} ZEC to sell · allowance ${fmtPct(p.grant.maxSellSlippageBps / 100)} under the oracle`}.</p>}
          <ol className="mt-2 space-y-1">
            {HF_LADDER.map((r) => (
              <li key={r.id}>
                <span className="num text-oil-ink3">HF {r.hf.toFixed(2)}</span> — {solanaRungPlain(r)}
              </li>
            ))}
          </ol>
        </details>
      </div>
      {resize && (
        <div className="text-[13.5px]" data-testid="sol-resize-note">
          <p className="font-semibold">The keeper&rsquo;s permission does not cover your whole loan.</p>
          <p className="mt-1 text-oil-ink2">{resize.sentence}</p>
          {resize.onKeeperMaySell && (
            <div className="mt-2" role="radiogroup" aria-label="May the keeper sell your ZEC?">
              <p className="text-oil-ink3">May the keeper sell your ZEC if repaying is not enough?</p>
              <div className="mt-1 flex flex-wrap gap-2">
                <button type="button" role="radio" aria-checked={resize.keeperMaySell} className={`opt px-3 py-1.5 ${resize.keeperMaySell ? "sel" : ""}`} onClick={() => resize.onKeeperMaySell?.(true)} disabled={busy} data-testid="sol-resize-sell-yes">
                  Yes — repay, and sell if it must
                </button>
                <button type="button" role="radio" aria-checked={!resize.keeperMaySell} className={`opt px-3 py-1.5 ${resize.keeperMaySell ? "" : "sel"}`} onClick={() => resize.onKeeperMaySell?.(false)} disabled={busy} data-testid="sol-resize-sell-no">
                  No — repay from idle USDC only
                </button>
              </div>
            </div>
          )}
          {resize.keeperMaySell ? (
            <p className="mt-2" data-testid="sol-resize-risk-sells">The keeper may sell your ZEC to protect the loan.</p>
          ) : (
            <p className="mt-2" data-testid="sol-resize-risk-no-sell">The keeper may not sell your ZEC: if idle USDC cannot cover a fall, Kamino liquidates at a health factor of 1.00.</p>
          )}
        </div>
      )}
      <div className="flex flex-wrap gap-3">
        <button type="button" className="btn btn-brass" onClick={onClose} disabled={busy || (debtUsdc === 0 && collateralZec === 0 && p.accountZec.amount === 0n && p.accountUsdc.amount === 0n)} data-testid="sol-close">
          Repay everything and take my ZEC home
        </button>
        {resize && (
          <button type="button" className="btn btn-ghost" onClick={resize.onResize} disabled={busy} data-testid="sol-resize">
            Resize protection
          </button>
        )}
        {grant?.live && (
          <button type="button" className="btn btn-ghost" onClick={onRevoke} disabled={busy} data-testid="sol-revoke">
            Revoke the keeper&rsquo;s permission
          </button>
        )}
      </div>
    </MagicCard>
  );
}
