"use client";

import { useState } from "react";
import { useSession } from "@/lib/hooks";

/**
 * "Send ZEC on Base" needs a Base address typed into Coinbase — the single
 * place a user can send funds to the wrong address. So: show the connected
 * wallet's own address, copy it for them, and tell them how to check it.
 */
export default function WalletAddressCard() {
  const s = useSession();
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(s.address);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* selectable text remains */
    }
  }
  if (s.mode === "demo") {
    return (
      <div className="note mt-3" data-testid="wallet-address-card">
        <b className="text-oil-ink">Connect your wallet first</b> (top right) to see the Base address to paste into Coinbase.
      </div>
    );
  }
  return (
    <div className="mt-3 rounded-xl border border-brass/40 bg-brass/10 p-3.5" data-testid="wallet-address-card">
      <div className="text-[12.5px] font-semibold text-oil-ink">Paste this into Coinbase, on the Base network</div>
      <div className="mt-1.5 flex flex-wrap items-center gap-2">
        <code className="mono select-all rounded-lg border border-oil-line bg-oil-bg2 px-3 py-2 text-brass">{s.address}</code>
        <button className={`btn-ghost copy-btn ${copied ? "is-copied" : ""}`} onClick={copy} type="button" aria-live="polite">
          {copied ? (
            <>
              <span aria-hidden className="copy-check">✓</span>Copied
            </>
          ) : (
            "Copy"
          )}
        </button>
      </div>
      <p className="mt-2 text-[12.5px] text-oil-ink2">Check the first and last 4 characters ({s.address.slice(0, 6)}… …{s.address.slice(-4)}). Other networks are not recoverable.</p>
    </div>
  );
}
