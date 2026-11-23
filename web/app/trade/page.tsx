import { Choice, ChooserPage } from "@/components/Choice";

/** Spot swaps today; the ZEC perpetual is built on the account side and not live (`docs/MASTER-PLAN.md` §4 row 5). */
export default function Trade() {
  return (
    <ChooserPage title="Trade">
      <Choice title="Swap" line="cbZEC, cbBTC, WETH and USDC on Base." href="/spot" testId="trade-spot" />
      <Choice title="Long or short ZEC" line="A ZEC perpetual on Hyperliquid, owned by your account." status="Not live yet" testId="trade-perps" />
    </ChooserPage>
  );
}
