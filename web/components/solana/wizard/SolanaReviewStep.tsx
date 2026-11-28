"use client";

import { fmtPct, fmtUsd } from "@/lib/format";
import type { Mode } from "@/lib/mode";
import type { AccountAfterOpen, OpenStep, SolanaOpenPlan } from "@/lib/solana/plan";
import type { LoopPlan } from "@/lib/solana/loop";
import type { SolanaBorrowView } from "@/lib/solana/yield";
import Chip from "@/components/Chip";

/**
 * The one plain risk line shown before each button that leads to a signature. On a returning account it is the WHOLE
 * loan's (Next up 19): Kamino liquidates the combined position, so the slice's own figure would understate the risk.
 */
export function liquidationRisk(plan: SolanaOpenPlan, account?: AccountAfterOpen | null): string {
  if (account) {
    if (account.hf <= 1) return "Your whole loan can already be liquidated at today's price.";
    return account.liquidationPriceUsd !== null && Number.isFinite(account.hf)
      ? `If ZEC falls about ${Math.round(account.drawdownPct)} %, Kamino can liquidate part of your ZEC — that counts your whole loan, including what you had already borrowed.`
      : "Your account owes nothing after this, so nothing can be liquidated.";
  }
  return plan.drawdownPct !== null ? `If ZEC falls about ${Math.round(plan.drawdownPct)} %, Kamino can liquidate part of your ZEC.` : "You borrow nothing, so nothing can be liquidated.";
}

/**
 * Step 5: the numbers, the one-line risks, what will be signed, the acknowledgment. In Advanced mode, one more
 * decision: whether the keeper may sell ZEC (founder's decision 1, on by default). Saying no sets the grant's sell
 * budget to zero and swaps the "keeper may sell" line for the one that says what that costs. The long disclosures
 * live on the /docs page.
 */
export default function SolanaReviewStep({ plan, view, steps, loop, acknowledged, onAcknowledge, productMode, keeperMaySell, onKeeperMaySell, account = null }: {
  plan: SolanaOpenPlan; view: SolanaBorrowView; steps: OpenStep[]; loop: LoopPlan | null; acknowledged: boolean; onAcknowledge: (v: boolean) => void; mode: "demo" | "live";
  productMode: Mode; keeperMaySell: boolean; onKeeperMaySell: (v: boolean) => void; account?: AccountAfterOpen | null;
}) {
  return (
    <div className="space-y-4">
      <h2 className="text-[19px]">Review</h2>
      <div className="card p-5" data-testid="sol-review">
        <dl className="grid grid-cols-1 gap-2 text-[13px] sm:grid-cols-2">
          <div>
            <dt className="text-oil-ink3">Deposit</dt>
            <dd className="num">{plan.collateralZec} ZEC ≈ {fmtUsd(plan.collateralUsd)}</dd>
          </div>
          <div>
            <dt className="text-oil-ink3">Borrow</dt>
            <dd className="num">{plan.borrowUsdc > 0 ? `${fmtUsd(plan.borrowUsdc)} USDC` : "nothing"}</dd>
          </div>
          <div>
            <dt className="text-oil-ink3">{account ? "Health factor of this open alone" : "Health factor"}</dt>
            <dd className="num">{Number.isFinite(plan.entryHf) ? plan.entryHf.toFixed(2) : "∞"}</dd>
          </div>
          {account && (
            <div data-testid="sol-review-account-hf">
              <dt className="text-oil-ink3">Your whole loan after this</dt>
              <dd className="num">{account.hf <= 1 ? `health factor ${account.hf.toFixed(2)} — Kamino can liquidate it now` : `health factor ${Number.isFinite(account.hf) ? account.hf.toFixed(2) : "∞"} — what Kamino and the entry floor count`}</dd>
            </div>
          )}
          <div>
            <dt className="text-oil-ink3">Liquidation begins at</dt>
            <dd className="num">
              {account
                ? account.liquidationPriceUsd !== null ? `${fmtUsd(account.liquidationPriceUsd)} per ZEC, for your whole loan` : "never — no debt"
                : plan.liquidationPriceUsd !== null ? `${fmtUsd(plan.liquidationPriceUsd)} per ZEC` : "never — no debt"}
            </dd>
          </div>
          <div>
            <dt className="text-oil-ink3">Borrow rate</dt>
            <dd className="num">{view.borrowAprAfterPct !== null ? `${fmtPct(view.borrowAprAfterPct)} a year` : "—"}</dd>
          </div>
          {plan.borrowUsdc > 0 && loop && (
            <div data-testid="sol-review-loop">
              <dt className="text-oil-ink3">USDC goes</dt>
              <dd className="num">
                {loop.kind === "base" && loop.cell
                  ? `${fmtUsd(loop.crossUsdc)} crosses to Base into ${loop.cell.pool.token0}/${loop.cell.pool.token1} (${loop.cell.setting}); ${fmtUsd(loop.reserveUsdc)} stays on Solana as the reserve`
                  : "stays in your Oilskin account on Solana"}
              </dd>
            </div>
          )}
        </dl>
        {view.refusals.length > 0 && (
          <p className="mt-3 text-[13px]">
            <Chip kind="crit">refused</Chip> The yield service refuses this position today ({view.refusals.join(", ")}).
          </p>
        )}
      </div>

      {productMode === "advanced" && plan.borrowUsdc > 0 && (
        <div className="card p-4" data-testid="sol-keeper-sell">
          <div className="text-[14px] font-semibold">May the keeper sell your ZEC to protect this position?</div>
          <div role="radiogroup" aria-label="May the keeper sell your ZEC" className="mt-3 flex flex-wrap gap-2">
            <button type="button" role="radio" aria-checked={keeperMaySell} className={`opt px-3 py-1.5 ${keeperMaySell ? "sel" : ""}`} onClick={() => onKeeperMaySell(true)} data-testid="sol-keeper-sell-yes">
              Yes — repay, and sell if it must
            </button>
            <button type="button" role="radio" aria-checked={!keeperMaySell} className={`opt px-3 py-1.5 ${keeperMaySell ? "" : "sel"}`} onClick={() => onKeeperMaySell(false)} data-testid="sol-keeper-sell-no">
              No — repay from idle USDC only
            </button>
          </div>
        </div>
      )}

      <div className="space-y-1 text-[13.5px]">
        <p data-testid="sol-risk-liquidation">{liquidationRisk(plan, account)}</p>
        {keeperMaySell ? (
          <p data-testid="sol-risk-keeper-sells">The keeper may sell your ZEC to protect the loan.</p>
        ) : (
          <p data-testid="sol-risk-keeper-no-sell">The keeper may not sell your ZEC: if idle USDC cannot cover a fall, Kamino liquidates at a health factor of 1.00.</p>
        )}
      </div>

      <label className="flex items-start gap-3 text-[13.5px]">
        <input type="checkbox" className="mt-1" checked={acknowledged} onChange={(e) => onAcknowledge(e.target.checked)} data-testid="sol-ack-review" />
        <span>I understand these numbers describe today, ZEC can fall far enough to liquidate this position, and nothing here is advice.</span>
      </label>

      <details className="text-[13px] text-oil-ink2">
        <summary className="chev cursor-pointer">Details</summary>
        <p className="mt-2">
          Read from Solana at slot {view.slot?.toLocaleString() ?? "—"}{view.source === "live" ? "" : " (a snapshot, not live)"}. You will sign {steps.length} separate transactions:
        </p>
        <ol className="mt-1 space-y-1">
          {steps.map((s, i) => (
            <li key={s.id}>
              <span className="num text-oil-ink3">{i + 1}.</span> <b>{s.title}</b> — {s.sentence}
            </li>
          ))}
        </ol>
      </details>
    </div>
  );
}
