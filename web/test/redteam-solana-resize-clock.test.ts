/**
 * Red team 2026-11-28, RT-20261128-10 (Low): the Solana dashboard's "Resize protection" reads the grant at a clock
 * frozen when the wallet connected.
 *
 * web/app/solana/page.tsx sets `nowS` once (`useEffect(..., [connection, s.connected])`) and computes both the offer
 * (`resizeOffer(position, nowS, …)`) and the shown side of the click's check
 * (`resizeExisting = existingFromPosition(position, nowS)`) from it, while the click compares that against
 * `existingFromPosition(fresh, t)` at fresh chain time `t`. So (a) a grant that expires while the tab is open is never
 * offered a resize — the card keeps reading it as live — and (b) once the grant's period rolls, the period's spent
 * counters read as carried at the mount clock and reset at `t`, so `positionMoved` is true for an UNCHANGED position
 * and every click refuses with "Your position changed".
 *
 * What this proves: the behavioural tests below show the mechanism with the page's own lib functions (they pass today
 * and after a fix — documentation controls). The source pins are the failing assertions: the click must compare two
 * reads taken at the SAME clock, and the offer must be computed from a clock that does not stay at the connect time.
 *
 * Passing = the attack fails. No network: lib functions and a read of the page's source only.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { existingFromPosition, positionMoved, resizeOffer } from "../lib/solana/plan";

const DASH = readFileSync(join(__dirname, "..", "app", "solana", "page.tsx"), "utf8");
const MOUNT = 1_700_000_000;
const pos = (g: Record<string, bigint | number> = {}) =>
  ({
    exists: true,
    user: { grantEpoch: 0n },
    debtUsdcAccruedUnits: 1_000n * 10n ** 6n,
    collateralZecUnits: 10n * 10n ** 8n,
    grant: { version: 1, epoch: 0n, expiryTs: BigInt(MOUNT + 3_600), periodSecs: 86_400n, periodStartTs: BigInt(MOUNT - 80_000), repayUsdcPerPeriod: 1_000n * 10n ** 6n, repayUsdcSpent: 5n * 10n ** 6n, sellZecPerPeriod: 10n * 10n ** 8n, sellZecSpent: 0n, ...g },
  }) as never;

/** The body of the Resize click handler, from `onResize:` to the grant-only run it signs. */
function onResizeBody(): string {
  const i = DASH.indexOf("onResize:");
  assert.ok(i >= 0, "the dashboard's Resize handler is found");
  const j = DASH.indexOf("runSolanaGrantOnly", i);
  assert.ok(j > i, "the handler signs through runSolanaGrantOnly");
  return DASH.slice(i, j);
}

test("mechanism (a): a grant that lapsed after the page's clock was set is offered no resize at that clock", () => {
  const p = pos();
  const later = MOUNT + 7_200; // two hours on: the grant expired an hour ago
  assert.notEqual(resizeOffer(p, later, true), null, "at the chain's clock the loan has no live permission: a resize is due");
  assert.equal(resizeOffer(p, MOUNT, true), null, "at the connect-time clock the same grant still reads live");
});

test("mechanism (b): after the period rolls, the same position read at two clocks counts as 'moved'", () => {
  const p = pos({ expiryTs: BigInt(MOUNT + 30 * 86_400), repayUsdcPerPeriod: 500n * 10n ** 6n });
  const t = MOUNT + 7_200; // the period (start MOUNT-80000, 86400 s) rolled at MOUNT+6400
  assert.equal(positionMoved(existingFromPosition(p, MOUNT), existingFromPosition(p, t)), true, "spent counters carried at one clock, reset at the other");
  assert.equal(positionMoved(existingFromPosition(p, t), existingFromPosition(p, t)), false, "control: the same clock on both sides sees no move");
});

test("RT-20261128-10: the Resize click compares the shown position and the fresh read at the SAME clock", () => {
  const body = onResizeBody();
  const call = body.match(/positionMoved\(\s*([\s\S]*?),\s*existingFromPosition\(\s*fresh\s*,\s*(\w+)\s*\)\s*\)/);
  assert.ok(call, "the click checks the fresh read with positionMoved");
  const [, shownArg, clock] = call;
  const sameClock = new RegExp(`existingFromPosition\\(\\s*position\\s*,\\s*${clock}\\s*\\)`).test(shownArg!);
  assert.ok(sameClock, `the shown side "${shownArg!.trim()}" is not read at the click's clock "${clock}": a period roll or expiry since the page set its clock refuses an unchanged position`);
});

test("RT-20261128-10: the offer shown is not computed from a clock set once at connect", () => {
  const eff = DASH.match(/useEffect\(\(\)\s*=>\s*\{[^}]*?setNowS[\s\S]*?\},\s*\[([^\]]*)\]\)/);
  assert.ok(eff, "the effect that sets the dashboard's clock is found");
  const deps = eff[1]!.split(",").map((s) => s.trim());
  const refreshed = deps.some((d) => /position|refetch|tick|now/i.test(d)) || /setInterval/.test(eff[0]);
  const offerClock = DASH.match(/resizeOffer\(\s*position\s*,\s*(\w+)/)?.[1];
  assert.ok(refreshed || (offerClock !== undefined && offerClock !== "nowS"), `the clock behind resizeOffer re-reads only on [${deps.join(", ")}]: a grant that lapses while the tab is open is never offered a resize`);
});
