"use client";

import { ConnectButton } from "@rainbow-me/rainbowkit";
import { ZEC_FORMS, shortAddress } from "@zyo/shared";
import SolanaWalletButton from "@/components/solana/SolanaWalletButton";
import { formatZecUnits, type WalletReading, type ZecDetection } from "@/lib/zecDetect";

/** Short form of an address on either chain (`shortAddress` leaves a Solana address whole). */
const short = (a: string): string => (a.startsWith("0x") ? shortAddress(a) : a.length > 12 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a);

/** One wallet's line: what was read, in plain words. A failed read says so and never reads as "none". */
function line(chain: string, token: string, decimals: number, r: WalletReading): string {
  switch (r.state) {
    case "not-connected":
      return `${chain}: not connected.`;
    case "not-readable":
      return `${chain}: ${r.why}`;
    case "loading":
      return `${chain}: reading your wallet…`;
    case "error":
      return `${chain}: could not read your wallet just now. Choose below where your ZEC is.`;
    case "read":
      return r.units > 0n
        ? `${chain}: found ${formatZecUnits(r.units, decimals)} ${token} in wallet ${short(r.address)}.`
        : `${chain}: no ${token} in wallet ${short(r.address)}.`;
  }
}

/** The "check your wallets" card at the top of /onboard (master plan item 28). */
export default function ZecWalletCheck({ detection }: { detection: ZecDetection }) {
  const zec = ZEC_FORMS["zec-solana-bridged"];
  const cbzec = ZEC_FORMS["cbzec-base"];
  return (
    <section className="card p-5" data-testid="zec-detect">
      <h2 className="text-[15px]">Check your wallets first</h2>
      <p className="mt-1 text-[13px] text-oil-ink2">
        Connect a Solana or Base wallet and Oilskin looks for ZEC in it. This only reads your balance: no signature, nothing moves.
      </p>
      <div className="mt-3 flex flex-wrap items-start gap-2">
        <SolanaWalletButton />
        <ConnectButton label="Connect Base wallet" showBalance={false} chainStatus="none" accountStatus="address" />
      </div>
      <ul className="mt-3 space-y-1 text-[13px]">
        <li data-testid="zec-detect-solana" data-state={detection.solana.state}>
          {line("Solana", "ZEC", zec.decimals, detection.solana)}
        </li>
        <li data-testid="zec-detect-base" data-state={detection.base.state}>
          {line("Base", "cbZEC", cbzec.decimals, detection.base)}
        </li>
      </ul>
      <details className="mt-3 text-[12.5px] text-oil-ink3">
        <summary className="chev cursor-pointer">Details</summary>
        <ul className="mt-1.5 list-disc pl-5">
          <li>
            Only the real ZEC on Solana (token <code className="break-all">{zec.assetRef}</code>) and the real cbZEC on Base
            (token <code className="break-all">{cbzec.assetRef}</code>) count. A look-alike token is never matched, even one
            whose address starts the same way.
          </li>
          <li>ZEC in a Zcash wallet or on an exchange cannot be seen from a browser. Choose it below.</li>
          <li>The balance is read through a public blockchain node, which sees the wallet address. Nothing is sent to Oilskin.</li>
        </ul>
      </details>
    </section>
  );
}
