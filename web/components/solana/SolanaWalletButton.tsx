"use client";

import dynamic from "next/dynamic";
import { useEffect, useState } from "react";
import { PHONE_WALLET_UNSUPPORTED, phoneWalletConnectUnsupported } from "@/lib/solana/mobile";

// Rendered on the client only: the adapter reads window.* wallets, which a server render cannot see.
const WalletMultiButton = dynamic(async () => (await import("@solana/wallet-adapter-react-ui")).WalletMultiButton, { ssr: false, loading: () => <span className="btn btn-ghost opacity-60">Solana wallet…</span> });

export default function SolanaWalletButton() {
  // Read after mount, so the server render and the first client render agree (AUDIT-2026-11-23 WB-4).
  const [unsupported, setUnsupported] = useState(false);
  useEffect(() => setUnsupported(phoneWalletConnectUnsupported(navigator.userAgent)), []);
  return (
    <span className="inline-flex flex-col items-start gap-1">
      <WalletMultiButton className="btn btn-brass" data-testid="solana-wallet-button" />
      {unsupported && (
        <span className="max-w-[22rem] text-[12px] text-oil-ink3" data-testid="solana-phone-unsupported">
          {PHONE_WALLET_UNSUPPORTED}
        </span>
      )}
    </span>
  );
}
