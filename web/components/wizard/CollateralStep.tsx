"use client";

import { COLLATERAL_SYMBOLS, type CollateralSymbol } from "@zyo/shared";
import { COLLATERAL_ASSETS } from "@/lib/chain";
import type { MarketRead } from "@/lib/reads";
import { fmtAmount, fmtPct, fmtUsd } from "@/lib/format";
import { amountNumber } from "@/lib/wizard";
import { TokenMark } from "@/components/TokenMark";
import { BorderBeam } from "../magicui/BorderBeam";
import Chip from "@/components/Chip";

// ZEC first, disabled with its reason (`docs/MASTER-PLAN.md` D14). Display order only: the default
// selection is cbBTC (new/page.tsx, wizard.ts defaultWizardState) and the registry checks iterate the
// shared COLLATERAL_SYMBOLS; neither depends on this order.
const DISPLAY_ORDER: readonly CollateralSymbol[] = ["cbZEC", ...COLLATERAL_SYMBOLS.filter((s) => s !== "cbZEC")];

export default function CollateralStep({
  market,
  collateral,
  amount,
  balance,
  wrongNetwork = false,
  registryOpen = {},
  onCollateral,
  onAmount,
}: {
  market: MarketRead;
  collateral: CollateralSymbol;
  amount: string;
  /** Wallet balance in human units, when known (live mode). */
  balance?: number;
  wrongNetwork?: boolean;
  /**
   * For a `switch: "registry"` row (cbZEC): true only when the registry's isEnabled reads true and the lane read is
   * open (MASTER-PLAN Next up 1). The shared `enabled` flag stays false for it and never opens it.
   */
  registryOpen?: Partial<Record<CollateralSymbol, boolean>>;
  onCollateral: (c: CollateralSymbol) => void;
  onAmount: (a: string) => void;
}) {
  const r = market.reserves[collateral];
  const amt = amountNumber(amount);

  const isOn = (sym: CollateralSymbol) => COLLATERAL_ASSETS[sym].enabled || (COLLATERAL_ASSETS[sym].switch === "registry" && registryOpen[sym] === true);
  const detailed = DISPLAY_ORDER.filter((sym) => !isOn(sym) || COLLATERAL_ASSETS[sym].riskNotes.length > 0 || sym === collateral);

  return (
    <div className="space-y-5">
      <div>
        <h2 className="text-[19px]">Deposit</h2>
        <p className="mt-1 text-[13.5px] text-oil-ink2">Pick what you lock up, and how much.</p>
      </div>
      {wrongNetwork && (
        <div className="note note-warn" role="alert" data-testid="wrong-network-note">
          Your wallet is on another network. Switch it to Base to continue.
        </div>
      )}
      <div className="grid gap-3 sm:grid-cols-3" role="radiogroup" aria-label="Collateral">
        {DISPLAY_ORDER.map((sym) => {
          const a = COLLATERAL_ASSETS[sym];
          const res = market.reserves[sym];
          const usable = isOn(sym) && !!res && res.usageAsCollateralEnabled && res.isActive && !res.isFrozen;
          const sel = collateral === sym;
          return (
            <button
              key={sym}
              type="button"
              role="radio"
              aria-checked={sel}
              disabled={!usable}
              className={`opt flex min-w-0 flex-col items-stretch justify-start ${sel ? "sel" : ""}`}
              onClick={() => usable && onCollateral(sym)}
              data-testid={`collateral-${sym}`}
            >
              {/* The chosen asset carries the brass light the home hero uses; none when reduced motion is asked for. */}
              {sel && <BorderBeam size={70} duration={7} />}
              <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
                <TokenMark symbol={sym} size={28} />
                <span className="font-semibold">{sym}</span>
                {usable ? null : <Chip kind="mute">not yet</Chip>}
              </div>
              {usable && res ? (
                <div className="num mt-2 text-[13px] text-oil-ink2">{fmtUsd(res.priceUsd)}</div>
              ) : (
                <p className="mt-2 text-[12.5px] leading-relaxed text-oil-ink2" data-testid={`disabled-reason-${sym}`}>
                  {a.disabledReason ? `${a.disabledReason.split(". ")[0]}.` : "Unavailable right now."}
                </p>
              )}
            </button>
          );
        })}
      </div>

      <div>
        <label className="label" htmlFor="amount">
          Amount of {collateral}
        </label>
        <div className="relative">
          <input
            id="amount"
            className="input pr-28 text-[17px]"
            inputMode="decimal"
            value={amount}
            onChange={(e) => onAmount(e.target.value.replace(/[^0-9.]/g, ""))}
            data-testid="amount"
          />
          <div className="absolute right-3 top-1/2 flex -translate-y-1/2 items-center gap-2 text-[13px] text-oil-ink3">
            {collateral}
            {balance !== undefined && (
              <button type="button" className="rounded-md border border-brass/35 px-2 py-0.5 text-[12px] font-semibold text-brass hover:bg-brass/10" onClick={() => onAmount(String(balance))}>
                MAX {fmtAmount(balance, 6)}
              </button>
            )}
          </div>
        </div>
        <p className="num mt-1.5 text-[13px] text-oil-ink2">≈ {r ? fmtUsd(amt * r.priceUsd) : "—"}</p>
        {balance !== undefined && amt > balance && (
          <p className="mt-1 text-[13px] text-status-warn" data-testid="over-balance">
            Your wallet holds {fmtAmount(balance, 6)} {collateral} on Base. Move more to Base first.
          </p>
        )}
        {balance !== undefined && balance === 0 && (
          <p className="mt-1 text-[13px] text-oil-ink2" data-testid="zero-balance">
            No {collateral} in this wallet on Base yet.
          </p>
        )}
      </div>

      <details className="text-[13px] text-oil-ink2">
        <summary className="chev cursor-pointer">Details</summary>
        <div className="mt-2 space-y-3">
          <p>
            Prices come from the Aave oracle ({market.source === "live" ? "read live" : `snapshot ${market.readAt.slice(0, 10)}`}). Aave v3 on Base accepts cbBTC and WETH today.
            {registryOpen.cbZEC ? " cbZEC lends on the Morpho cbZEC/USDC market, priced by that market's oracle; its LLTV (liquidation loan-to-value, the most it lends before liquidation) is shown as its liquidation threshold." : ""}
          </p>
          {detailed.map((sym) => {
            const a = COLLATERAL_ASSETS[sym];
            const res = market.reserves[sym];
            return (
              <div key={sym}>
                <b className="text-oil-ink">{sym}</b>
                {res && isOn(sym) && (
                  <span className="num text-oil-ink3">
                    {" "}
                    · liquidation threshold {fmtPct(res.liquidationThresholdBps / 100, 0)} · liquidation penalty {fmtPct(res.liquidationBonusBps / 100, 1)}
                  </span>
                )}
                {!isOn(sym) && a.disabledReason && <p className="mt-0.5">{a.disabledReason}</p>}
                {a.riskNotes.map((n) => (
                  <p key={n} className="mt-0.5 text-oil-ink3">
                    · {n}
                  </p>
                ))}
              </div>
            );
          })}
        </div>
      </details>
    </div>
  );
}
