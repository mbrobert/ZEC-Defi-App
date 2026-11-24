"use client";

import Link from "next/link";
import { useState } from "react";
import { ZEC_ORIGINS, originReachesLendingVenue, zecRoutesFrom, type ZecOrigin } from "@zyo/shared";
import { COUNTRY_OPTIONS, EXCLUDED_REGIONS, US_STATES, cbZecEligibility } from "@/lib/onboarding";
import CbzecAddressCard from "@/components/CbzecAddressCard";
import WalletAddressCard from "@/components/WalletAddressCard";
import Chip from "@/components/Chip";
import { BlurFade } from "@/components/magicui/BlurFade";
import { BorderBeam } from "@/components/magicui/BorderBeam";
import ZecRouteCard from "@/components/ZecRouteCard";
import ZecBridgeIn from "@/components/ZecBridgeIn";

/**
 * Door 2 (`docs/ZEC-FORMS-AND-DOORS-2026-09-15.md` §4): one question, then only that answer's steps.
 * The long reasons, the unmeasured questions and the full risk list live on /docs and behind each
 * route's one "Details".
 */
const ORIGIN_LABELS: Record<ZecOrigin, string> = {
  "zcash-address": "In my own Zcash wallet",
  exchange: "On an exchange",
  solana: "Already on Solana",
  base: "Already on Base",
};

export default function OnboardPage() {
  const [country, setCountry] = useState("");
  const [usState, setUsState] = useState("");
  const [origin, setOrigin] = useState<ZecOrigin | null>(null);
  const elig = country ? cbZecEligibility(country, country === "US" ? usState || undefined : undefined) : null;

  return (
    <div className="mx-auto max-w-3xl space-y-5">
      <BlurFade>
        <header>
          <h1 className="text-[26px]">Where is your ZEC?</h1>
        </header>
      </BlurFade>

      <section data-testid="zec-origin">
        <div className="grid gap-2 sm:grid-cols-2">
          {ZEC_ORIGINS.map((o) => {
            const on = origin === o;
            return (
              <button key={o} type="button" className={`opt text-left ${on ? "sel" : ""}`} aria-pressed={on} data-origin={o} onClick={() => setOrigin(on ? null : o)}>
                {on && <BorderBeam size={70} duration={7} />}
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold">{ORIGIN_LABELS[o]}</span>
                  {originReachesLendingVenue(o) ? <Chip kind="good">Can end in a loan</Chip> : <Chip kind="mute">No loan from here</Chip>}
                </div>
              </button>
            );
          })}
        </div>
      </section>

      {origin === "exchange" && (
        <section className="card p-5" data-testid="jurisdiction">
          <h2 className="text-[15px]">Does Coinbase send cbZEC where you live?</h2>
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <div>
              <label className="label" htmlFor="country">
                Country / region
              </label>
              <select id="country" className="input" value={country} onChange={(e) => { setCountry(e.target.value); setUsState(""); }}>
                <option value="">Choose…</option>
                {COUNTRY_OPTIONS.map((c) => (
                  <option key={c.code} value={c.code}>
                    {c.name}
                  </option>
                ))}
              </select>
            </div>
            {country === "US" && (
              <div>
                <label className="label" htmlFor="state">
                  State
                </label>
                <select id="state" className="input" value={usState} onChange={(e) => setUsState(e.target.value)}>
                  <option value="">Choose…</option>
                  {US_STATES.map((s) => (
                    <option key={s.code} value={s.code}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>
          {elig && (
            <div className={`note mt-3 ${elig.status === "eligible" ? "" : elig.status === "excluded" ? "note-crit" : "note-warn"}`} data-testid="eligibility" data-status={elig.status}>
              {elig.status === "eligible" && <Chip kind="good">Eligible</Chip>}
              {elig.status === "excluded" && <Chip kind="crit">Excluded</Chip>}
              {elig.status === "unverified" && <Chip kind="warn">Unverified</Chip>}
              {elig.status === "unknown" && <Chip kind="mute">Unknown</Chip>}{" "}
              {elig.reason}
              {(elig.status === "excluded" || elig.status === "unknown") && (
                <span className="mt-1 block text-oil-ink">
                  Other ways in: withdraw to your own Zcash wallet (below), or <Link href="/spot" className="text-brass">swap for cbZEC</Link>.
                </span>
              )}
            </div>
          )}
          <details className="mt-3 text-[12.5px] text-oil-ink3">
            <summary className="chev cursor-pointer">Details</summary>
            <ul className="mt-1.5 list-disc pl-5">
              {EXCLUDED_REGIONS.map((r) => (
                <li key={r.code}>{r.label}</li>
              ))}
              <li>…and more: Coinbase has not published the full list.</li>
            </ul>
          </details>
        </section>
      )}

      {origin !== null && (
        <section className="space-y-3" data-testid="zec-routes" data-origin={origin}>
          {zecRoutesFrom(origin).map((r) => (
            <ZecRouteCard key={r.id} route={r} />
          ))}
          {/* The in-app bridge-in. It renders nothing unless NEXT_PUBLIC_ZEC_ENTRY_ENABLED=1, and then only a closed note
              until the facts file carries the entry's readiness line. */}
          {origin === "zcash-address" && <ZecBridgeIn />}
        </section>
      )}

      {(origin === "exchange" || origin === "base") && (
        <section className="space-y-3">
          {origin === "exchange" && <WalletAddressCard />}
          <CbzecAddressCard />
        </section>
      )}

      {origin === "base" && (
        <p className="text-[13px] text-oil-ink2" data-testid="already-on-base">
          Already on Base with cbBTC or WETH? <Link href="/new?collateral=cbBTC" className="text-brass">Borrow against them</Link>.
        </p>
      )}
    </div>
  );
}
