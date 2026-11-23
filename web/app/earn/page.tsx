import { Choice, ChooserPage } from "@/components/Choice";

/** Earning with borrowed USDC. The launch pool is USDC/cbZEC on Aero (D19); its integration is not built yet. */
export default function Earn() {
  return (
    <ChooserPage title="Earn with your USDC">
      <Choice title="USDC/cbZEC pool on Aero" line="Provide liquidity with the USDC you borrowed, from your own account on Base." status="Not live yet" testId="earn-aero" />
      <Choice title="Borrow first" line="Earning starts from USDC borrowed against your ZEC." href="/borrow" testId="earn-borrow-first" />
    </ChooserPage>
  );
}
