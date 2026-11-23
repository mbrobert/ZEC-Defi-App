/**
 * One route from "where is your ZEC?" — Door 2's card (`docs/ZEC-FORMS-AND-DOORS-2026-09-15.md` §4).
 *
 * The card is short on purpose: a one-line answer, a numbered list with one line per step, the one
 * custody line where custody changes hands, and the way on. The long wording, the registry's reason
 * a route stops and the list of unmeasured questions stay in the registry (`@zyo/shared`) and sit
 * behind one collapsed "Details"; the full lists are on /docs. Nothing is hidden for good, and the
 * risk line still comes before the link out.
 */
import Link from "next/link";
import { zecRouteForm, type ZecRoute } from "@zyo/shared";
import Chip from "@/components/Chip";
import BridgeCustodyNote from "@/components/BridgeCustodyNote";

/** Short wording for the card; the registry's long steps stay in `@zyo/shared`. */
const SHORT: Record<string, { headline: string; steps: string[]; next?: { href: string; label: string } }> = {
  "zcash-to-solana": {
    headline: "Bring it to Solana, then borrow USDC on Kamino.",
    steps: [
      "Ask the bridge for a deposit address and send ZEC to it from your wallet.",
      "The bridge puts the same amount in your Solana wallet as a token.",
      "Borrow USDC against that token.",
    ],
    next: { href: "/solana/new", label: "Start the Solana loan" },
  },
  "already-on-solana": {
    headline: "Nothing to move. Check the mint, then borrow.",
    steps: ["Check your token's mint matches the one below.", "Borrow USDC against it."],
    next: { href: "/solana/new", label: "Start the Solana loan" },
  },
  "cbzec-on-base": {
    headline: "You can swap cbZEC here. You cannot borrow against it yet.",
    steps: ["Check the token address in the box below.", "Swap it for USDC."],
    next: { href: "/spot", label: "Swap" },
  },
  "exchange-to-cbzec": {
    headline: "Coinbase sends cbZEC to Base. No loan from there.",
    steps: ["Deposit ZEC to Coinbase (it asks who you are).", "Choose “Send ZEC on Base” and paste your wallet address.", "Check the token in the box below."],
  },
  "exchange-to-zcash": {
    headline: "Or withdraw to your own Zcash wallet, then borrow on Solana.",
    steps: ["Withdraw ZEC to a Zcash address you control.", "Then pick “In my own Zcash wallet” above."],
  },
};

export default function ZecRouteCard({ route }: { route: ZecRoute }) {
  const form = zecRouteForm(route);
  const short = SHORT[route.id];
  const steps = short?.steps ?? [...route.steps];
  const reaches = route.outcome === "reaches-a-lending-venue";

  return (
    <article className="card p-5" data-testid="zec-route" data-route={route.id} data-outcome={route.outcome}>
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-[15px]">{short?.headline ?? route.headline}</h3>
        {reaches && <Chip kind="good">Ends in a loan</Chip>}
      </div>

      <ol className="mt-3 space-y-1.5 text-[13.5px] text-oil-ink2" data-testid="route-steps">
        {steps.map((s, i) => (
          <li key={s} className="flex gap-3">
            <span aria-hidden className="grid h-5 w-5 flex-none place-items-center rounded-full border border-oil-line text-[11px] font-semibold">
              {i + 1}
            </span>
            <span>{s}</span>
          </li>
        ))}
      </ol>

      {route.custodyGap && (
        <div className="mt-3">
          <BridgeCustodyNote direction="in" />
        </div>
      )}

      {reaches && <p className="mt-3 text-[12.5px] text-oil-ink3">Oilskin&rsquo;s Solana program is not deployed yet.</p>}

      {short?.next && (
        <p className="mt-3">
          <Link href={short.next.href} className="btn-brass" data-testid="route-next">
            {short.next.label}
          </Link>
        </p>
      )}

      <details className="mt-3 text-[12.5px] text-oil-ink3">
        <summary className="chev cursor-pointer">Details</summary>
        {route.stopsBecause && (
          <p className="mt-2 text-oil-ink2" data-testid="route-stops">
            {/* The registry's own sentence, verbatim. Never softened, never paraphrased on screen. */}
            {route.stopsBecause}
          </p>
        )}
        {route.unverified.length > 0 && (
          <div className="mt-2" data-testid="route-unverified">
            <div className="font-semibold text-oil-ink2">Not measured yet</div>
            <ul className="mt-1 space-y-1">
              {route.unverified.map((u) => (
                <li key={u}>— {u}</li>
              ))}
            </ul>
          </div>
        )}
        {form && (
          <p className="mono mt-2 text-[11.5px]">
            {form.chain === "solana" ? "mint" : "address"} {form.assetRef}
          </p>
        )}
      </details>
    </article>
  );
}
