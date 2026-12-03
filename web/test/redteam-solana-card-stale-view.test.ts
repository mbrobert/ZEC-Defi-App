/**
 * Red team RT-20261127-19 (Low): the Solana position card trusts any view labelled "live", whatever its age or the
 * service's own staleness flag.
 *
 * Flaw: web/components/solana/SolanaPositionCard.tsx:26-28 (`live = view.source === "live"`; `view.stale` and
 * `view.sampledAt` are never read) feeds the health factor (:29), the band chip (:42) and "ZEC $X now" (:64).
 * `fetchSolanaBorrow` (web/lib/solana/yield.ts) labels every 200 response "live" and keeps the service's `stale`
 * flag; react-query keeps the last live view on screen while a tab sits in the background (hooks.ts refetchInterval
 * without refetchIntervalInBackground, Providers.tsx refetchOnWindowFocus: false). So a read the service itself
 * marks stale, or one stamped hours ago, is shown to a returning holder as today's price, HF and "Healthy".
 *
 * What a fix must make true: a view that is stale (stale: true, or sampledAt older than the sign gate's freshness
 * window, measured against a clock read at render rather than the page's mount-time nowS) prices nothing on the card:
 * no numeric HF, no band chip, no "ZEC $X now". A fresh live view still renders all three (the control).
 *
 * Passing = the attack fails.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PublicKey } from "@solana/web3.js";

(globalThis as { React?: unknown }).React = React; // the components compile to React.createElement

const NOW_S = Math.floor(Date.now() / 1000);
const iso = (s: number) => new Date(s * 1000).toISOString();

async function renderCard(over: { stale: boolean; sampledAt: string }) {
  const { default: SolanaPositionCard } = await import("../components/solana/SolanaPositionCard");
  const { demoSolanaBorrow } = await import("../lib/solana/yield");
  // The snapshot's numbers relabelled as a live read; only the freshness fields vary between cases.
  const view = { ...demoSolanaBorrow(), source: "live", ...over } as ReturnType<typeof demoSolanaBorrow>;
  const token = { exists: true, amount: 0n } as never;
  // A live holder: 10 ZEC on Kamino, 3,000 USDC borrowed (inputs of the scenario, not market readings).
  const position = {
    owner: new PublicKey(new Uint8Array(32).fill(7)),
    account: new PublicKey(new Uint8Array(32).fill(9)),
    exists: true,
    user: null,
    obligation: null,
    collateralZecUnits: 10n * 10n ** 8n,
    debtUsdcUnits: 3_000n * 10n ** 6n,
    debtUsdcAccruedUnits: 3_000n * 10n ** 6n,
    accountZec: token,
    accountUsdc: token,
    walletZec: token,
    walletUsdc: token,
    grant: null,
    readSlot: 1,
  };
  const html = renderToStaticMarkup(
    React.createElement(SolanaPositionCard as never, { position, view, nowS: NOW_S, onClose: () => {}, onRevoke: () => {}, busy: false }),
  );
  const hf = /data-testid="sol-hf"[^>]*>([^<]*)</.exec(html)?.[1] ?? "";
  return { html, hf };
}

const NOW_PRICE = /ZEC \$[\d,.]+ now/;

test("control: a fresh live view (sampled 10 s ago, not stale) prices the loan now", async () => {
  const { html, hf } = await renderCard({ stale: false, sampledAt: iso(NOW_S - 10) });
  assert.match(hf, /^\d+\.\d{3}$/);
  assert.match(html, NOW_PRICE);
  assert.match(html, /Healthy/);
});

test("EXPLOIT: a live view the service flags stale is shown as today's price, HF and 'Healthy'", async () => {
  const { html, hf } = await renderCard({ stale: true, sampledAt: iso(NOW_S - 10) });
  // Safe outcome: a stale read prices nothing.
  assert.doesNotMatch(hf, /^\d/, `the card shows HF ${hf} from a read the service marked stale`);
  assert.doesNotMatch(html, NOW_PRICE, "the card labels a stale read's price as 'now'");
  assert.doesNotMatch(html, /Healthy/, "the band chip calls the loan healthy from a stale read");
});

test("EXPLOIT: a live view sampled three hours ago is shown as today's price, HF and 'Healthy'", async () => {
  const { html, hf } = await renderCard({ stale: false, sampledAt: iso(NOW_S - 3 * 3600) });
  // Safe outcome: a view older than the freshness window prices nothing.
  assert.doesNotMatch(hf, /^\d/, `the card shows HF ${hf} from a view sampled three hours ago`);
  assert.doesNotMatch(html, NOW_PRICE, "the card labels a three-hour-old price as 'now'");
  assert.doesNotMatch(html, /Healthy/, "the band chip calls the loan healthy from a three-hour-old view");
});
