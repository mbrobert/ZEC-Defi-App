/**
 * Red team RT-20261127-50: in a LIVE Solana session, a yield service that is down or slower than 6 s makes
 * `useSolanaBorrowView` (lib/solana/hooks.ts) return the 2026-09-12 demo snapshot, and the dashboard's position
 * card computes the holder's REAL health factor, its band chip and the collateral value from that snapshot's ZEC
 * price. The holder sees "healthy" on a loan that, at today's price, may be near liquidation.
 *
 * Passing = the attack fails: a live position is never given a health factor from a non-live view.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PublicKey } from "@solana/web3.js";

(globalThis as { React?: unknown }).React = React; // the components compile to React.createElement

const WEB = join(__dirname, "..");

async function renderCard(viewSource: "demo" | "live") {
  const { default: SolanaPositionCard } = await import("../components/solana/SolanaPositionCard");
  const { demoSolanaBorrow } = await import("../lib/solana/yield");
  // Setup (RT-20261127-19 fix): a live view is also fresh — not flagged stale, sampled now — as the card now requires.
  const view = { ...demoSolanaBorrow(), source: viewSource, ...(viewSource === "live" ? { stale: false, sampledAt: new Date().toISOString() } : {}) } as ReturnType<typeof demoSolanaBorrow>;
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
    React.createElement(SolanaPositionCard as never, { position, view, nowS: 1_800_000_000, onClose: () => {}, onRevoke: () => {}, busy: false }),
  );
  const hf = /data-testid="sol-hf"[^>]*>([^<]*)</.exec(html)?.[1] ?? "";
  return { html, hf, snapshotPrice: view.zecPriceUsd };
}

test("control: a live view gives the live position a health factor", async () => {
  const { hf } = await renderCard("live");
  assert.match(hf, /^\d+\.\d{3}$/);
});

test("EXPLOIT: the hook hands a live session the September snapshot when the yield service fails", () => {
  const src = readFileSync(join(WEB, "lib/solana/hooks.ts"), "utf8");
  const hook = src.slice(src.indexOf("export function useSolanaBorrowView"), src.indexOf("export function useLoopForecast"));
  // Safe outcome: outside offline/demo mode a failed fetch is reported as unavailable, never as the snapshot.
  assert.doesNotMatch(hook, /catch\s*\{\s*return demoSolanaBorrow\(\);/, "a failed live fetch returns the demo snapshot");
  assert.doesNotMatch(hook, /placeholderData:\s*demoSolanaBorrow\(\)/, "a live session's first render is the demo snapshot");
});

test("EXPLOIT: the live position's health factor is computed from the snapshot price", async () => {
  const { hf, html, snapshotPrice } = await renderCard("demo");
  assert.equal(snapshotPrice, 1126.80425, "the 2026-09-12 snapshot price");
  // Safe outcome: no number, and no band chip, from a view that is not live.
  assert.doesNotMatch(hf, /^\d/, `the card shows HF ${hf} for a real loan, priced at the September snapshot`);
  assert.doesNotMatch(html, /Healthy|healthy/, "the band chip calls the loan healthy from the snapshot");
});
