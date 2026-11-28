/**
 * Next up 18b: the dashboard's "Resize protection" lets the owner choose "no selling" in Advanced mode, the same rule
 * the open wizard uses — and what the card says is what the grant signs. Before 18b the dashboard decided from the
 * earlier grant alone, so an owner whose Advanced-mode "no" open never landed its grant (no record) was offered a
 * grant that lets the keeper sell, with no way to choose.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PublicKey } from "@solana/web3.js";
import { grantParamsFor, keeperMaySellFor, NOTHING_ADDED, resizeOffer } from "../lib/solana/plan";

(globalThis as { React?: unknown }).React = React; // the components compile to React.createElement

const WEB = join(__dirname, "..");
const NOW = 1_800_000_000;
const token = { exists: true, amount: 0n } as never;
/** A loan with no keeper permission at all (an open whose grant never landed): 10 ZEC, 3,000 USDC owed. */
const noGrant = {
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

test("keeperMaySellFor: Advanced follows the owner's choice; Simple keeps an earlier 'no' and otherwise sells (the wizard's rule)", () => {
  for (const priorNoSell of [false, true]) {
    for (const chosen of [false, true]) {
      assert.equal(keeperMaySellFor({ productMode: "advanced", chosen, priorNoSell }), chosen, `advanced, chosen ${chosen}, prior no ${priorNoSell}`);
      assert.equal(keeperMaySellFor({ productMode: "simple", chosen, priorNoSell }), !priorNoSell, `simple ignores a choice made before switching`);
    }
  }
});

test("resizeOffer: the sentence and the signed sell budget come from the same choice; no shortfall, no offer", () => {
  const no = resizeOffer(noGrant as never, NOW, false);
  assert.ok(no, "a loan with no permission is short");
  assert.equal(no!.keeperMaySell, false);
  assert.match(no!.sentence, /may not sell your ZEC/);
  const yes = resizeOffer(noGrant as never, NOW, true)!;
  assert.match(yes.sentence, /sell up to 10 ZEC/);
  // what each would sign
  assert.equal(grantParamsFor(NOTHING_ADDED, NOW, { keeperMaySell: no!.keeperMaySell }, no!.existing).sellZecPerPeriod, 0n);
  assert.equal(grantParamsFor(NOTHING_ADDED, NOW, { keeperMaySell: yes.keeperMaySell }, yes.existing).sellZecPerPeriod, noGrant.collateralZecUnits);
  assert.equal(resizeOffer({ ...noGrant, debtUsdcUnits: 0n, debtUsdcAccruedUnits: 0n } as never, NOW, true), null, "no loan, nothing to resize");
});

async function renderCard(resize: Record<string, unknown>, busy = false) {
  const { default: SolanaPositionCard } = await import("../components/solana/SolanaPositionCard");
  const { demoSolanaBorrow } = await import("../lib/solana/yield");
  const view = { ...demoSolanaBorrow(), source: "live" } as ReturnType<typeof demoSolanaBorrow>;
  return renderToStaticMarkup(
    React.createElement(SolanaPositionCard as never, { position: noGrant, view, nowS: NOW, onClose: () => {}, onRevoke: () => {}, busy, resize }),
  );
}

test("the card: Advanced shows the sell choice beside Resize, Simple does not; the risk is stated before the button either way", async () => {
  const offer = resizeOffer(noGrant as never, NOW, false)!;
  const advanced = await renderCard({ sentence: offer.sentence, onResize: () => {}, keeperMaySell: false, onKeeperMaySell: () => {} });
  assert.match(advanced, /data-testid="sol-resize-sell-yes"/);
  assert.match(advanced, /aria-checked="true"[^>]*data-testid="sol-resize-sell-no"/, "the 'no' the owner chose is the one selected");
  assert.match(advanced, /data-testid="sol-resize-risk-no-sell"/);
  assert.ok(advanced.indexOf("sol-resize-risk-no-sell") < advanced.indexOf('data-testid="sol-resize"'), "the risk comes before the button");

  const simple = await renderCard({ sentence: resizeOffer(noGrant as never, NOW, true)!.sentence, onResize: () => {}, keeperMaySell: true });
  assert.doesNotMatch(simple, /sol-resize-sell-(yes|no)/, "Simple mode makes no extra decision");
  assert.match(simple, /data-testid="sol-resize-risk-sells"/);
  assert.ok(simple.indexOf("sol-resize-risk-sells") < simple.indexOf('data-testid="sol-resize"'));
});

test("the dashboard signs the choice it shows: one keeperMaySell feeds the offer and the grant, and the mode is read", () => {
  const page = readFileSync(join(WEB, "app/solana/page.tsx"), "utf8");
  assert.match(page, /useMode\(\)/);
  assert.match(page, /const keeperMaySell = keeperMaySellFor\(/);
  assert.match(page, /resizeOffer\([^)]*shownMaySell\)/, "the sentence is built from the value shown");
  assert.match(page, /const signed = keeperMaySell;/, "the click fixes the value signed from the one shown");
  assert.match(page, /runSolanaGrantOnly\(\{[^}]*grantChoice: \{ keeperMaySell: signed \}/, "the grant signs that value");
  assert.doesNotMatch(page, /grantChoice: \{ keeperMaySell: !priorNoSell \}/, "not the earlier grant's choice alone");
  const wizard = readFileSync(join(WEB, "app/solana/new/page.tsx"), "utf8");
  assert.match(wizard, /keeperMaySellFor\(/, "the open wizard uses the same rule");
});

test("review of 18b: while a resize is in flight the choice is frozen — the radios are disabled and the page shows the value being signed", async () => {
  const offer = resizeOffer(noGrant as never, NOW, true)!;
  const inFlight = await renderCard({ sentence: offer.sentence, onResize: () => {}, keeperMaySell: true, onKeeperMaySell: () => {} }, true);
  for (const id of ["sol-resize-sell-yes", "sol-resize-sell-no"]) {
    assert.match(inFlight, new RegExp(`disabled=""[^>]*data-testid="${id}"`), `${id} is disabled while busy`);
  }
  const page = readFileSync(join(WEB, "app/solana/page.tsx"), "utf8");
  // the value signed is fixed at the click and is what the card shows until the run ends (a mode switch included)
  assert.match(page, /signingChoice\.current = keeperMaySell;/);
  assert.match(page, /grantChoice: \{ keeperMaySell: signed \}/);
  assert.match(page, /const shownMaySell = busy && signingChoice\.current !== null \? signingChoice\.current : keeperMaySell;/);
  assert.match(page, /resizeOffer\(position, nowS, shownMaySell\)/);
  // a "no" left by another wallet or an earlier grant does not carry over: the default follows the position read now
  assert.match(page, /useEffect\(\(\) => setResizeSellChoice\(!priorNoSell\), \[priorNoSell, walletKey\]\);/);
});

test("RT-20261128-10/-11 review: the dashboard's clock ticks while idle, a 'no' that changed since the read refuses, and the wizard's default follows this wallet's 'no' both ways", async () => {
  const { priorNoSellOf } = await import("../lib/solana/plan");
  // one reading: a signed record with a zero sell budget, live or lapsed (revoke keeps version and budget)
  assert.equal(priorNoSellOf({ grant: { version: 1, sellZecPerPeriod: 0n } }), true);
  assert.equal(priorNoSellOf({ grant: { version: 0, sellZecPerPeriod: 0n } }), false, "never signed");
  assert.equal(priorNoSellOf({ grant: { version: 1, sellZecPerPeriod: 5n } }), false);
  assert.equal(priorNoSellOf(null), false);
  const page = readFileSync(join(WEB, "app/solana/page.tsx"), "utf8");
  assert.match(page, /const tick = setInterval\(readClock, 60_000\);\s*return \(\) => clearInterval\(tick\);\s*\}, \[connection, s\.connected, position\]\);/, "a grant that lapses with the tab idle is shown lapsed within a minute");
  assert.match(page, /if \(priorNoSellOf\(fresh\) !== priorNoSellOf\(position\)\) throw/, "a 'no' that appeared or went since the read refuses before signing");
  const wizard = readFileSync(join(WEB, "app/solana/new/page.tsx"), "utf8");
  assert.match(wizard, /const priorNoSell = priorNoSellOf\(position && s\.publicKey && position\.owner\.equals\(s\.publicKey\) \? position : null\);/, "only this wallet's record counts");
  assert.match(wizard, /setKeeperMaySell\(!priorNoSell\);\s*\}, \[priorNoSell, walletKey\]\);/, "two-way, reset per wallet");
});
