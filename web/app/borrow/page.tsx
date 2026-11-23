import Link from "next/link";
import { Choice, ChooserPage } from "@/components/Choice";

/** Where a ZEC holder borrows. Solana is the lane that is built; cbZEC on Base waits on D18. */
export default function Borrow() {
  return (
    <ChooserPage
      title="Borrow against ZEC"
      foot={
        <>
          Holding cbBTC or WETH on Base?{" "}
          <Link href="/new" className="font-semibold text-oil-ink2 underline underline-offset-4 hover:text-brass">
            Borrow against that
          </Link>
        </>
      }
    >
      <Choice title="My ZEC is in a Zcash wallet or on an exchange" line="Move it to where it can be borrowed against first." href="/onboard" testId="borrow-bring-in" />
      <Choice title="My ZEC is on Solana" line="Borrow USDC on Kamino against bridged ZEC." href="/solana/new" testId="borrow-solana" />
      <Choice title="I hold cbZEC on Base" line="Borrow USDC on Morpho against cbZEC." status="Not live yet" testId="borrow-cbzec" />
    </ChooserPage>
  );
}
