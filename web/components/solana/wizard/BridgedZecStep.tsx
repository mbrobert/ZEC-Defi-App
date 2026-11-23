"use client";

import { KAMINO_WORDING, SOLANA_DISCLOSURES } from "@/lib/solana/copy";

/** The step's title and the first disclosure's title are one string (SOLANA-ARCHITECTURE §8). */
const STEP_TITLE = SOLANA_DISCLOSURES.bridged_zec.title;

/**
 * Step 1: what the user's ZEC on Solana is — two lines, the acknowledgment, and Kamino's own words in Details.
 * The full risk list lives on the /docs page.
 */
export default function BridgedZecStep({ acknowledged, onAcknowledge }: { acknowledged: boolean; onAcknowledge: (v: boolean) => void }) {
  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-[19px]">{STEP_TITLE}</h2>
        <p className="mt-1 text-[13.5px] text-oil-ink2">Kamino, the lending market, and Circle, which issues USDC, can change the rules for it.</p>
      </div>
      <label className="flex items-start gap-3 text-[13.5px]">
        <input type="checkbox" className="mt-1" checked={acknowledged} onChange={(e) => onAcknowledge(e.target.checked)} data-testid="ack-bridged" />
        <span>I understand: Kamino can change its rules, Circle can freeze USDC, and I exit through the Oilskin program.</span>
      </label>
      <details className="text-[13px] text-oil-ink2">
        <summary className="chev cursor-pointer">Details</summary>
        <blockquote className="card mt-2 border-l-4 border-oil-brass p-4 text-oil-ink" data-testid="kamino-wording">
          <p>{KAMINO_WORDING.quote}</p>
          <footer className="mt-2 text-[12px] text-oil-ink3">
            — Kamino, {KAMINO_WORDING.source}, read {KAMINO_WORDING.readAt.slice(0, 10)}.{" "}
            <a className="underline" href={KAMINO_WORDING.learnMore} target="_blank" rel="noreferrer">
              Kamino&rsquo;s &ldquo;learn more&rdquo; link
            </a>
          </footer>
        </blockquote>
      </details>
    </div>
  );
}
