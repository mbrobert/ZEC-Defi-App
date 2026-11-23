"use client";

import Link from "next/link";
import { BlurFade } from "@/components/magicui/BlurFade";
import { DotPattern } from "@/components/magicui/DotPattern";
import { MagicCard } from "@/components/magicui/MagicCard";
import Chip from "@/components/Chip";

/**
 * The home page is three things: one sentence, the order of steps, and the three things a ZEC holder can do.
 * Everything else lives on /docs (the founder, 2026-11-23: "too many tabs and words; the less friction the
 * better"). ZEC leads and cbBTC / WETH is a side door on /borrow (`docs/MASTER-PLAN.md` D14).
 */
const STEPS = [
  { n: 1, title: "Bring your ZEC in", href: "/onboard" },
  { n: 2, title: "Borrow USDC against it", href: "/borrow" },
  { n: 3, title: "Earn or trade with the USDC", href: "/earn" },
];

const ACTIONS = [
  { href: "/borrow", title: "Borrow", line: "Get USDC against your ZEC. Keep the ZEC.", status: null },
  { href: "/earn", title: "Earn", line: "Put the USDC in the USDC/cbZEC pool on Aero.", status: "Not live yet" },
  { href: "/trade", title: "Trade", line: "Swap ZEC, or go long or short.", status: null },
] as const;

export default function Home() {
  return (
    <div className="space-y-12 pb-4">
      <section className="relative pt-6 lg:pt-12">
        <DotPattern
          className="-z-10 -mx-4 text-brass/30 sm:-mx-6"
          style={{ maskImage: "radial-gradient(ellipse 60% 80% at 20% 30%, #000 20%, transparent 75%)", WebkitMaskImage: "radial-gradient(ellipse 60% 80% at 20% 30%, #000 20%, transparent 75%)" }}
        />
        <BlurFade>
          <h1 className="max-w-[16ch] text-[40px] leading-[1.04] sm:text-[56px]">Put your ZEC to work without selling it</h1>
        </BlurFade>
        <BlurFade delay={0.1}>
          <p className="mt-5 max-w-[46ch] text-[17px] text-oil-ink2">Borrow dollars against it, then earn or trade with them.</p>
        </BlurFade>
        <BlurFade delay={0.2}>
          <div className="mt-8 flex flex-wrap gap-3">
            <Link href="/borrow" className="btn-brass btn-lg" data-testid="home-start">
              Borrow against ZEC
            </Link>
            <Link href="/dashboard" className="btn-ghost btn-lg">
              Positions
            </Link>
          </div>
        </BlurFade>
      </section>

      <section aria-label="How it works">
        <ol className="grid gap-px overflow-hidden rounded-card border border-oil-line bg-oil-line sm:grid-cols-3" data-testid="home-steps">
          {STEPS.map((s) => (
            <li key={s.n} className="bg-oil-surface">
              <Link href={s.href} className="flex items-center gap-3 px-5 py-4 transition hover:bg-white/[0.03]">
                <span className="grid h-7 w-7 flex-none place-items-center rounded-full border border-brass/60 text-[13px] font-semibold text-brass">{s.n}</span>
                <span className="font-semibold">{s.title}</span>
              </Link>
            </li>
          ))}
        </ol>
      </section>

      <section className="grid gap-4 sm:grid-cols-3" aria-label="What you can do">
        {ACTIONS.map((a) => (
          <Link key={a.href} href={a.href} className="group" data-testid={`home-action-${a.title.toLowerCase()}`}>
            <MagicCard className="h-full p-6">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-[22px]">{a.title}</h2>
                {a.status && <Chip kind="mute">{a.status}</Chip>}
              </div>
              <p className="mt-2 text-[14.5px] text-oil-ink2">{a.line}</p>
              <span className="mt-5 inline-block text-[14px] font-semibold text-brass group-hover:underline">Open</span>
            </MagicCard>
          </Link>
        ))}
      </section>
    </div>
  );
}
