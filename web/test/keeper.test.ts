import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BASE_TOKENS, CURATED_POOLS, HF_LADDER } from "@zyo/shared";
import { DEMO_KEEPER_GRANT } from "../lib/demo";
import { GRANT_EXPIRY_WARN_DAYS, MAX_GRANT_TOKEN_LINES, RUNGS_SERVED_BY_UNWIND, describeGrant, grantCoversOpen, grantDebtUsd, grantMatchesPlan, grantSizingComplete, mergeGrantLines, rungPlain, sizingBasisOf, sizingChanged, type KeeperGrantRead } from "../lib/keeper";
import { DEMO_DEPLOYMENT, KEEPER_GRANT_EXPIRY_DAYS, UNWIND_SELECTOR } from "../lib/plan";
import { grantLineCaps } from "../lib/execute";

/** Caps that never bind, for the tests below that are about which lines are carried, not how large. */
const OPEN_CAPS: Readonly<Record<string, bigint>> = Object.fromEntries(
  Object.values(BASE_TOKENS).map((t) => [t.address.toLowerCase(), 10n ** 40n]),
);

const NOW = 1_800_000_000;
const LIVE = { ...DEMO_DEPLOYMENT, demo: false, keeper: "0x9999999999999999999999999999999999999999" as const };

const grant = (over: Partial<KeeperGrantRead> = {}): KeeperGrantRead => ({
  keeper: LIVE.keeper,
  target: LIVE.router,
  selector: UNWIND_SELECTOR,
  active: true,
  maxValuePerPeriod: 0n,
  valueSpent: 0n,
  period: 86_400,
  expiry: NOW + 10 * 86_400,
  periodStart: NOW,
  allowCallback: true,
  tokens: [{ token: BASE_TOKENS.USDC.address, symbol: "USDC", amountPerPeriod: 1_000_000n, spent: 0n }],
  readAt: new Date(NOW * 1000).toISOString(),
  ...over,
});

test("a live grant reports the rungs it can actually serve, and never claims the warning rung", () => {
  const s = describeGrant(grant(), { keeperConfigured: true, nowSeconds: NOW });
  assert.equal(s.kind, "active");
  assert.equal(s.daysLeft, 10);
  assert.match(s.label, /10 days left/);
  assert.deepEqual(
    s.rungsCovered.map((r) => r.id),
    ["repay", "derisk", "emergency"],
  );
  assert.deepEqual(
    s.rungsUncovered.map((r) => r.id),
    ["warn"],
  );
  // The warning rung is a message. No permission produces it, so no permission
  // may be said to cover it.
  assert.equal(RUNGS_SERVED_BY_UNWIND.length, HF_LADDER.length - 1);
  assert.match(rungPlain(HF_LADDER[0], "cbBTC"), /nothing is signed or moved/);
});

test("a lapsed grant is reported as lapsed, not as silence", () => {
  const s = describeGrant(grant({ expiry: NOW - 1 }), { keeperConfigured: true, nowSeconds: NOW });
  assert.equal(s.kind, "expired");
  assert.equal(s.tone, "crit");
  assert.deepEqual(s.rungsCovered, []);
  assert.match(s.plain, /expired/);
  assert.match(s.plain, /nobody will reduce it for you/);
});

/**
 * The exact failure this round exists to prevent: a grant that LOOKS live but
 * cannot act, because `allowCallback` is false. Every keeper dispatch would
 * revert `NotActivePeripheral` inside the router and nothing would be
 * broadcast while the position rode to liquidation.
 */
test("a grant without allowCallback is reported as unable to act, in plain words", () => {
  const s = describeGrant(grant({ allowCallback: false }), { keeperConfigured: true, nowSeconds: NOW });
  assert.equal(s.kind, "cannot-act");
  assert.equal(s.tone, "crit");
  assert.deepEqual(s.rungsCovered, []);
  assert.match(s.plain, /every keeper attempt would fail/);
  assert.ok(!/allowCallback/.test(s.plain), "the plain sentence must not require reading the ABI");
  assert.equal(grantMatchesPlan(grant({ allowCallback: false }), { router: LIVE.router, selector: UNWIND_SELECTOR, keeper: LIVE.keeper }), false);
});

test("a grant with no token budget cannot repay or close, and says so", () => {
  const s = describeGrant(grant({ tokens: [] }), { keeperConfigured: true, nowSeconds: NOW });
  assert.equal(s.kind, "no-budget");
  assert.match(s.plain, /refused by your own account/);
  const zeroed = describeGrant(grant({ tokens: [{ token: BASE_TOKENS.USDC.address, symbol: "USDC", amountPerPeriod: 0n, spent: 0n }] }), { keeperConfigured: true, nowSeconds: NOW });
  assert.equal(zeroed.kind, "no-budget");
});

test("G-HIGH-1: a live pool token with no budget line is 'no budget', not 'active' — by name", () => {
  const live = [
    { address: BASE_TOKENS.USDC.address, symbol: "USDC" },
    { address: BASE_TOKENS.WETH.address, symbol: "WETH" },
  ];
  // The grant budgets USDC only (the old dashboard re-grant): the WETH leg cannot be swapped.
  const s = describeGrant(grant(), { keeperConfigured: true, nowSeconds: NOW, livePoolTokens: live });
  assert.equal(s.kind, "no-budget");
  assert.match(s.label, /WETH/);
  assert.match(s.plain, /no daily budget for WETH/);
  assert.deepEqual(s.rungsCovered, []);
  // A zero WETH line is the same as no line.
  const zero = describeGrant(grant({ tokens: [...grant().tokens, { token: BASE_TOKENS.WETH.address, symbol: "WETH", amountPerPeriod: 0n, spent: 0n }] }), { keeperConfigured: true, nowSeconds: NOW, livePoolTokens: live });
  assert.equal(zero.kind, "no-budget");
  // With a real WETH line the grant is active; USDC never needs a pool line of its own (it is the repay line).
  const ok = describeGrant(grant({ tokens: [...grant().tokens, { token: BASE_TOKENS.WETH.address, symbol: "WETH", amountPerPeriod: 24n * 10n ** 18n, spent: 0n }] }), { keeperConfigured: true, nowSeconds: NOW, livePoolTokens: live });
  assert.equal(ok.kind, "active");
  // No positions → nothing to check → unchanged.
  assert.equal(describeGrant(grant(), { keeperConfigured: true, nowSeconds: NOW, livePoolTokens: [] }).kind, "active");
});

test("M-HIGH-2: an unsupported venue outranks a live grant — the permission is real, the protection is not", () => {
  const s = describeGrant(grant(), { keeperConfigured: true, nowSeconds: NOW, venueSupported: false });
  assert.equal(s.kind, "venue-unsupported");
  assert.equal(s.tone, "crit");
  assert.deepEqual(s.rungsCovered, [], "no rung is served on a venue the keeper cannot read");
  assert.match(s.plain, /cannot see this position/);
  assert.match(s.plain, /repay or close it yourself/);
  // The default is unchanged: a supported venue with a live grant is active.
  assert.equal(describeGrant(grant(), { keeperConfigured: true, nowSeconds: NOW, venueSupported: true }).kind, "active");
  assert.equal(describeGrant(grant(), { keeperConfigured: true, nowSeconds: NOW }).kind, "active");
  // No keeper configured still wins over everything: there is nothing to be unsupported.
  assert.equal(describeGrant(grant(), { keeperConfigured: false, nowSeconds: NOW, venueSupported: false }).kind, "not-configured");
});

test("no grant, and no keeper at all, are different states and both say what it means for the user", () => {
  const none = describeGrant(null, { keeperConfigured: true, nowSeconds: NOW });
  assert.equal(none.kind, "not-granted");
  assert.match(none.plain, /nobody will reduce it for you/);
  const noKeeper = describeGrant(grant(), { keeperConfigured: false, nowSeconds: NOW });
  assert.equal(noKeeper.kind, "not-configured");
  assert.match(noKeeper.plain, /nothing watches this position/);
  for (const s of [none, noKeeper]) assert.deepEqual(s.rungsCovered, []);
});

test("an expiry inside the keeper's own warning window is amber here too, not a green light", () => {
  const s = describeGrant(grant({ expiry: NOW + (GRANT_EXPIRY_WARN_DAYS - 1) * 86_400 }), { keeperConfigured: true, nowSeconds: NOW });
  assert.equal(s.kind, "active");
  assert.equal(s.tone, "warn");
  assert.match(s.plain, /very soon/);
  // The keeper warns and notifies inside GRANT_EXPIRY_WARN_S (7 days); the two
  // surfaces must agree on when protection is "about to lapse".
  const cfg = readFileSync(join(__dirname, "../../agent/src/config.ts"), "utf8");
  const m = cfg.match(/grantExpiryWarnS:\s*([0-9_ *]+),/);
  assert.ok(m, "the keeper no longer declares grantExpiryWarnS");
  // e.g. "7 * 86_400"
  const seconds = m![1]
    .split("*")
    .map((x) => Number(x.replace(/[_\s]/g, "")))
    .reduce((a, b) => a * b, 1);
  assert.equal(GRANT_EXPIRY_WARN_DAYS * 86_400, seconds, "the UI's amber window must equal the keeper's");
  assert.equal(describeGrant(grant({ expiry: NOW + (GRANT_EXPIRY_WARN_DAYS + 3) * 86_400 }), { keeperConfigured: true, nowSeconds: NOW }).tone, "good");
});

test("grantMatchesPlan only accepts the exact grant this build asks users to sign", () => {
  const expected = { router: LIVE.router, selector: UNWIND_SELECTOR, keeper: LIVE.keeper };
  assert.equal(grantMatchesPlan(grant(), expected), true);
  assert.equal(grantMatchesPlan(grant({ target: BASE_TOKENS.USDC.address }), expected), false);
  assert.equal(grantMatchesPlan(grant({ selector: "0xdeadbeef" }), expected), false);
  assert.equal(grantMatchesPlan(grant({ keeper: "0x1111111111111111111111111111111111111111" }), expected), false);
  assert.equal(grantMatchesPlan(grant({ active: false }), expected), false);
  assert.equal(grantMatchesPlan(null, expected), false);
});

test("the demo grant is the same shape the wizard asks for, so demo mode cannot show a permission the product does not build", () => {
  assert.equal(DEMO_KEEPER_GRANT.selector, UNWIND_SELECTOR);
  assert.equal(DEMO_KEEPER_GRANT.target, DEMO_DEPLOYMENT.router);
  assert.equal(DEMO_KEEPER_GRANT.allowCallback, true);
  assert.equal(DEMO_KEEPER_GRANT.maxValuePerPeriod, 0n);
  assert.equal(DEMO_KEEPER_GRANT.period, 86_400);
  assert.ok(DEMO_KEEPER_GRANT.tokens.length >= 3);
  assert.ok(DEMO_KEEPER_GRANT.tokens.every((t) => t.amountPerPeriod > 0n), "the chain refuses a zero budget line");
  const granted = DEMO_KEEPER_GRANT.expiry - KEEPER_GRANT_EXPIRY_DAYS * 86_400;
  assert.equal(new Date(granted * 1000).toISOString(), "2026-08-30T14:03:00.000Z", "the demo grant expires exactly 30 days after the demo position was opened");
});

/**
 * CROSS-AREA SEAM. The previous round's worst outcome was a grant the user
 * signed that the keeper could not use: it broadcast nothing while positions
 * rode to liquidation. The keeper publishes the shape it needs in
 * `agent/src/abi/oilskin.ts`; this asserts the grant this UI actually builds is
 * that shape, read from the keeper's own source rather than agreed in prose.
 */
test("the grant the web asks users to sign is exactly the grant the keeper plans", () => {
  const p = join(__dirname, "../../agent/src/abi/oilskin.ts");
  assert.ok(existsSync(p), "the keeper's ABI module is missing — the seam cannot be checked");
  const src = readFileSync(p, "utf8");

  // The selector the keeper reads its grant with, by SIGNATURE, not by hex.
  const sig = src.match(/"StrategyRouter\.unwind":\s*toFunctionSelector\(\s*"([^"]+)"/);
  assert.ok(sig, "the keeper no longer derives the unwind selector from a signature");
  assert.equal(sig![1], "unwind((address,uint256[],(uint160,uint160),(uint256,uint256,uint16,bytes),uint256,uint256,uint256))");

  const shape = src.slice(src.indexOf("export const KEEPER_GRANT_SHAPE"));
  assert.ok(shape.length > 0, "the keeper no longer publishes KEEPER_GRANT_SHAPE");
  assert.match(shape, /targetRole:\s*"StrategyRouter"/);
  assert.match(shape, /selector:\s*GRANT_SELECTORS\["StrategyRouter\.unwind"\]/);
  assert.match(shape, /allowCallback:\s*true/);

  // …and what this UI builds.
  const built = describeGrant(grant(), { keeperConfigured: true, nowSeconds: NOW });
  assert.equal(built.kind, "active");
  assert.equal(grantMatchesPlan(grant(), { router: LIVE.router, selector: UNWIND_SELECTOR, keeper: LIVE.keeper }), true);
});


// ---- Reduction 2 (FLOWS.md §9, 2026-11-23): an open re-uses a live grant only when it covers THIS open ----

const EXPECTED = { router: LIVE.router, selector: UNWIND_SELECTOR, keeper: LIVE.keeper };
const NEED = [
  { token: BASE_TOKENS.USDC.address, amountPerPeriod: 1_000_000n },
  { token: BASE_TOKENS.WETH.address, amountPerPeriod: 5n },
];
const covering = (over: Partial<KeeperGrantRead> = {}) =>
  grant({
    expiry: NOW + 20 * 86_400,
    tokens: [
      { token: BASE_TOKENS.USDC.address, symbol: "USDC", amountPerPeriod: 1_000_000n, spent: 0n },
      { token: BASE_TOKENS.WETH.address, symbol: "WETH", amountPerPeriod: 9n, spent: 0n },
    ],
    ...over,
  });

test("reduction 2: a live grant of the right shape whose every line covers the new sizing, not about to lapse → re-used", () => {
  assert.equal(grantCoversOpen(covering(), EXPECTED, NEED, NOW), true);
});

test("reduction 2: a budget line smaller than this open needs (the debt grew) → asked again", () => {
  assert.equal(grantCoversOpen(covering({ tokens: [{ token: BASE_TOKENS.USDC.address, symbol: "USDC", amountPerPeriod: 999_999n, spent: 0n }, { token: BASE_TOKENS.WETH.address, symbol: "WETH", amountPerPeriod: 9n, spent: 0n }] }), EXPECTED, NEED, NOW), false);
});

test("reduction 2: a token this open needs that the grant has no line for (a new pool's other leg) → asked again", () => {
  assert.equal(grantCoversOpen(covering({ tokens: [{ token: BASE_TOKENS.USDC.address, symbol: "USDC", amountPerPeriod: 2_000_000n, spent: 0n }] }), EXPECTED, NEED, NOW), false);
});

test("reduction 2: a grant inside the keeper's own expiry-warning window → asked again (it would lapse under the new position)", () => {
  assert.equal(grantCoversOpen(covering({ expiry: NOW + GRANT_EXPIRY_WARN_DAYS * 86_400 }), EXPECTED, NEED, NOW), false);
  assert.equal(grantCoversOpen(covering({ expiry: NOW + GRANT_EXPIRY_WARN_DAYS * 86_400 + 1 }), EXPECTED, NEED, NOW), true);
});

test("reduction 2: wrong shape, inactive, no callback, a different period, or nothing read → asked again", () => {
  assert.equal(grantCoversOpen(covering({ active: false }), EXPECTED, NEED, NOW), false);
  assert.equal(grantCoversOpen(covering({ allowCallback: false }), EXPECTED, NEED, NOW), false);
  assert.equal(grantCoversOpen(covering({ keeper: "0x1111111111111111111111111111111111111111" }), EXPECTED, NEED, NOW), false);
  assert.equal(grantCoversOpen(covering({ period: 3_600 }), EXPECTED, NEED, NOW), false);
  assert.equal(grantCoversOpen(null, EXPECTED, NEED, NOW), false);
});


// ---- Review of reduction 2 (2026-11-23): one nullable debt read, and a re-grant that never drops a line ----

const acct = (over: Record<string, unknown> = {}) =>
  ({ deployed: true, aave: { totalDebtUsd: 10_000 }, venues: { venues: [{ debtUsdc: 0 }], otherDebtUsdc: 500, unreadableReason: null }, ...over }) as never;

test("grantDebtUsd: Aave debt + every other venue's, in USD; 0 for an account not yet deployed", () => {
  assert.deepEqual(grantDebtUsd(acct(), 1), { usd: 10_500 });
  assert.deepEqual(grantDebtUsd(acct({ deployed: false, aave: null }), 1), { usd: 0 });
  assert.deepEqual(grantDebtUsd(acct({ venues: null }), 1), { usd: 10_000 });
});

test("grantDebtUsd refuses, by name, whenever a debt figure is actually missing — never sizes from 0", () => {
  assert.ok("refused" in grantDebtUsd(null, 1));
  assert.ok("refused" in grantDebtUsd(acct({ aave: null }), 1));
  assert.ok("refused" in grantDebtUsd(acct({ venues: { venues: [], otherDebtUsdc: 0, unreadableReason: "registry unreadable" } }), 1));
  assert.ok("refused" in grantDebtUsd(acct({ venues: { venues: [{ debtUsdc: null }], otherDebtUsdc: 0, unreadableReason: "debt row failed" } }), 1));
});

test("grantDebtUsd: a price or HF disagreement with every debt read is NOT a missing debt", () => {
  assert.deepEqual(grantDebtUsd(acct({ venues: { venues: [{ debtUsdc: 500 }], otherDebtUsdc: 500, unreadableReason: "prices disagree" } }), 1), { usd: 10_500 });
});

test("mergeGrantLines: the new sizing wins for every token it lists; every live line it does not list is kept", () => {
  const U = BASE_TOKENS.USDC.address, W = BASE_TOKENS.WETH.address, C = BASE_TOKENS.cbBTC.address;
  const merged = mergeGrantLines([{ token: U, amountPerPeriod: 100n }, { token: C, amountPerPeriod: 7n }], [
    { token: U, symbol: "USDC", amountPerPeriod: 300n, spent: 0n },
    { token: W, symbol: "WETH", amountPerPeriod: 9n, spent: 0n },
  ], true, OPEN_CAPS);
  assert.ok(!(merged instanceof Error));
  const by = Object.fromEntries((merged as { token: string; amountPerPeriod: bigint }[]).map((l) => [l.token, l.amountPerPeriod]));
  // An outdated larger USDC line is NOT re-signed with a fresh expiry; the WETH line of another position survives.
  assert.deepEqual(by, { [U]: 100n, [C]: 7n, [W]: 9n });
});

test("grantCoversOpen: a grant read only in part, or one with an ETH budget, never covers", () => {
  assert.equal(grantCoversOpen(covering({ complete: false }), EXPECTED, NEED, NOW), false);
  assert.equal(grantCoversOpen(covering({ maxValuePerPeriod: 1n }), EXPECTED, NEED, NOW), false);
});

test("mergeGrantLines refuses by name past the contract's MAX_TOKEN_LIMITS instead of dropping a line", () => {
  assert.equal(MAX_GRANT_TOKEN_LINES, 8);
  const many = Array.from({ length: 9 }, (_, i) => ({ token: `0x${(i + 1).toString(16).padStart(40, "0")}` as `0x${string}`, amountPerPeriod: 1n }));
  assert.ok(mergeGrantLines(many, []) instanceof Error);
});


test("mergeGrantLines: once every position was sized, a live line no position needs is dropped, not renewed", () => {
  const U = BASE_TOKENS.USDC.address, W = BASE_TOKENS.WETH.address;
  const live = [{ token: W, symbol: "WETH", amountPerPeriod: 9n, spent: 0n }];
  const complete = mergeGrantLines([{ token: U, amountPerPeriod: 100n }], live, false) as { token: string }[];
  assert.deepEqual(complete.map((l) => l.token), [U]);
  const partial = mergeGrantLines([{ token: U, amountPerPeriod: 100n }], live, true, OPEN_CAPS) as { token: string }[];
  assert.deepEqual(partial.map((l) => l.token), [U, W]);
});


// ---- Next up 13: a carried line is the read RPC's answer, so it is checked before the owner re-signs it ----

test("mergeGrantLines: a live line for a token this app does not know is not carried into the new grant", () => {
  const U = BASE_TOKENS.USDC.address;
  const stranger = "0x00000000000000000000000000000000000000aa" as `0x${string}`;
  const merged = mergeGrantLines([{ token: U, amountPerPeriod: 100n }], [{ token: stranger, symbol: "?", amountPerPeriod: 10n ** 30n, spent: 0n }], true, OPEN_CAPS);
  assert.ok(!(merged instanceof Error));
  assert.deepEqual((merged as { token: string }[]).map((l) => l.token), [U]);
});

test("mergeGrantLines: a carried line larger than this app would ever size for its token is carried only at that size", () => {
  const U = BASE_TOKENS.USDC.address, W = BASE_TOKENS.WETH.address;
  const caps = { ...OPEN_CAPS, [W.toLowerCase()]: 1_000n };
  const over = mergeGrantLines([{ token: U, amountPerPeriod: 100n }], [{ token: W, symbol: "WETH", amountPerPeriod: 10n ** 30n, spent: 0n }], true, caps);
  assert.ok(!(over instanceof Error));
  assert.equal((over as { token: string; amountPerPeriod: bigint }[]).find((l) => l.token === W)?.amountPerPeriod, 1_000n, "an inflated line is not re-signed above the cap");
  const under = mergeGrantLines([{ token: U, amountPerPeriod: 100n }], [{ token: W, symbol: "WETH", amountPerPeriod: 999n, spent: 0n }], true, caps);
  assert.equal((under as { token: string; amountPerPeriod: bigint }[]).find((l) => l.token === W)?.amountPerPeriod, 999n, "a line under the cap is carried unchanged");
});

test("mergeGrantLines: a line this app sized yesterday survives a re-grant after an honest price rise or a smaller debt (review M-1)", () => {
  const U = BASE_TOKENS.USDC.address, W = BASE_TOKENS.WETH.address;
  const sizedThen = grantLineCaps(10_000, { WETH: 2_500 })[W.toLowerCase()]; // 8 WETH
  for (const now of [grantLineCaps(10_000, { WETH: 2_600 }), grantLineCaps(9_000, { WETH: 2_500 })]) {
    const r = mergeGrantLines([{ token: U, amountPerPeriod: 100n }], [{ token: W, symbol: "WETH", amountPerPeriod: sizedThen, spent: 0n }], true, now);
    assert.ok(!(r instanceof Error), "the re-grant is not refused");
    assert.equal((r as { token: string; amountPerPeriod: bigint }[]).find((l) => l.token === W)?.amountPerPeriod, now[W.toLowerCase()], "trimmed to today's figure");
  }
});

test("mergeGrantLines: a carried line with no cap to check it against refuses the re-grant", () => {
  const U = BASE_TOKENS.USDC.address, C = BASE_TOKENS.cbBTC.address;
  const caps: Record<string, bigint> = { ...OPEN_CAPS };
  delete caps[C.toLowerCase()];
  const r = mergeGrantLines([{ token: U, amountPerPeriod: 100n }], [{ token: C, symbol: "cbBTC", amountPerPeriod: 1n, spent: 0n }], true, caps);
  assert.ok(r instanceof Error);
  assert.match((r as Error).message, /cannot check/);
});

test("grantLineCaps: each token's cap is the line grantTokenLimits would size for it from the whole debt", () => {
  const caps = grantLineCaps(10_000, { WETH: 2_500, cbBTC: 80_000 });
  // USDC: 2 × debt in 6 dp; WETH: 2 × 10,000 / 2,500 = 8 WETH; cbBTC: 0.25 cbBTC; AERO: the fixed fee line.
  assert.equal(caps[BASE_TOKENS.USDC.address.toLowerCase()], 20_000_000_000n);
  assert.equal(caps[BASE_TOKENS.WETH.address.toLowerCase()], 8n * 10n ** 18n);
  assert.equal(caps[BASE_TOKENS.cbBTC.address.toLowerCase()], 25_000_000n);
  assert.equal(caps[BASE_TOKENS.AERO.address.toLowerCase()], 10n ** 23n);
  assert.equal(caps[BASE_TOKENS.cbZEC.address.toLowerCase()], undefined, "no price, no cap: a carried cbZEC line would refuse");
});


// ---- Next up 35 (RT-20261124-1): one chain-only answer to "may a re-grant drop an unlisted live line?" ----

const CBZEC_POOL_DEF = CURATED_POOLS.find((p) => p.id === "aero-cbzec-usdc")!;
const lpAcct = (over: Record<string, unknown> = {}) =>
  ({
    deployed: true,
    lpUnreadable: null,
    lpDetailUnread: [],
    lpPositions: [{ positionId: 3n, venue: "direct", pool: CBZEC_POOL_DEF }],
    lpDirectConfigured: true,
    lpDirectOverflow: { held: 1, scanned: 1 },
    ...over,
  }) as never;

test("grantSizingComplete: a whole read with every pool known is complete; an undeployed account has nothing to size", () => {
  assert.equal(grantSizingComplete(lpAcct()), true);
  assert.equal(grantSizingComplete(lpAcct({ lpDirectConfigured: false, lpDirectOverflow: null })), true);
  assert.equal(grantSizingComplete(lpAcct({ deployed: false, lpPositions: [], lpDirectOverflow: null })), true);
});

test("grantSizingComplete: an unreadable list, a row with no pool, or an account not read is incomplete", () => {
  assert.equal(grantSizingComplete(lpAcct({ lpUnreadable: "LP positions unreadable: 1 of 2 listed positions did not return their details" })), false);
  assert.equal(grantSizingComplete(lpAcct({ lpPositions: [{ positionId: 3n, venue: "direct", pool: undefined }] })), false);
  assert.equal(grantSizingComplete(null), false);
});

test("grantSizingComplete: a direct list cut off at the venue's window, or whose window was not read, is incomplete", () => {
  assert.equal(grantSizingComplete(lpAcct({ lpDirectOverflow: { held: 600, scanned: 512 } })), false, "a stranger's dust NFTs push a real position out of the list");
  assert.equal(grantSizingComplete(lpAcct({ lpDirectOverflow: null })), false, "the overflow read failed");
  assert.equal(grantSizingComplete(lpAcct({ lpDirectOverflow: { held: 512, scanned: 512 } })), true, "a full window that holds everything is whole");
});

test("Next up 35: an incomplete sizing carries the live cbZEC line at its cap — it never refuses for a stranger's dust", () => {
  const U = BASE_TOKENS.USDC.address, Z = BASE_TOKENS.cbZEC.address;
  const live = [{ token: Z, symbol: "cbZEC", amountPerPeriod: 5n * 10n ** 8n, spent: 0n }];
  const merged = mergeGrantLines([{ token: U, amountPerPeriod: 100n }], live, !grantSizingComplete(lpAcct({ lpDirectOverflow: { held: 600, scanned: 512 } })), OPEN_CAPS);
  assert.ok(!(merged instanceof Error));
  assert.ok((merged as { token: string }[]).some((l) => l.token === Z));
});

// ---- Next up 130: a grant is never re-signed from a read the account has outgrown ----

const basisAcct = (over: Record<string, unknown> = {}) =>
  ({ deployed: true, aave: { totalDebtUsd: 10_000 }, venues: { venues: [{ debtUsdc: 0 }], otherDebtUsdc: 0, unreadableReason: null }, lpPositionIds: [7n], lpPositionIdsDirect: [3n], lpUnreadable: null, lpPositions: [], lpDirectConfigured: false, ...over }) as never;

test("130: sizingBasisOf tags engine and direct ids apart and prices the debt at USDC 1; an unreadable debt is no basis", () => {
  assert.deepEqual(sizingBasisOf(basisAcct()), { deployed: true, lpIds: ["d:3", "e:7"], debtUsdc: 10_000, complete: true });
  assert.equal(sizingBasisOf(basisAcct({ lpUnreadable: "LP positions unreadable" })), null, "a list that did not read compares nothing");
  assert.equal(sizingBasisOf(basisAcct({ lpDirectConfigured: true, lpDirectOverflow: { held: 600, scanned: 512 } }))!.complete, false);
  assert.deepEqual(sizingBasisOf(basisAcct({ lpPositionIds: [3n], lpPositionIdsDirect: [] }))!.lpIds, ["e:3"], "engine 3 is not direct 3");
  assert.equal(sizingBasisOf(basisAcct({ aave: null })), null);
  assert.equal(sizingBasisOf(null), null);
});

test("130: sizingChanged — a new position or a new borrow is a change; a closed one, repaid debt or interest is not", () => {
  const B = { deployed: true, complete: true };
  const then = { ...B, lpIds: ["e:7"], debtUsdc: 10_000 };
  assert.match(sizingChanged(then, { ...B, lpIds: ["e:7", "d:9"], debtUsdc: 10_000 }) ?? "", /a liquidity position was opened/);
  assert.match(sizingChanged(then, { ...B, lpIds: ["e:7"], debtUsdc: 15_000 }) ?? "", /debt rose from 10000.00 to 15000.00/);
  assert.equal(sizingChanged(then, { ...B, lpIds: [], debtUsdc: 2_000 }), null, "a smaller need");
  assert.equal(sizingChanged(then, { ...B, lpIds: ["e:7"], debtUsdc: 10_001 }), null, "interest over minutes");
  assert.equal(sizingChanged(then, { ...B, lpIds: ["e:7"], debtUsdc: 10_101 }), null, "1 % + 1 USDC is the edge");
  assert.notEqual(sizingChanged(then, { ...B, lpIds: ["e:7"], debtUsdc: 10_101.01 }), null);
  assert.match(sizingChanged({ ...then, deployed: false }, then) ?? "", /was created/);
  assert.match(sizingChanged(then, { ...then, complete: false }) ?? "", /could not all be listed/);
  assert.equal(sizingChanged({ ...then, complete: false }, { ...then, complete: false }), null, "an incomplete sizing carries every line already");
  assert.equal(sizingChanged(then, { ...B, lpIds: ["e:7", "e:8"], debtUsdc: 12_000 }, { newIds: 1, extraDebtUsdc: 2_000 }), null, "this open's own effect");
  assert.notEqual(sizingChanged(then, { ...B, lpIds: ["e:7", "e:8", "e:9"], debtUsdc: 12_000 }, { newIds: 1, extraDebtUsdc: 2_000 }), null);
});

test("130: both pages wire it — the dashboard re-grant compares a fresh read before merging; /new passes its basis and a refetch", () => {
  const dash = readFileSync(join(__dirname, "../app/dashboard/page.tsx"), "utf8");
  const check = dash.indexOf("const changed = sizingChanged(then, nowBasis)");
  const merge = dash.indexOf("const merged = mergeGrantLines(limits");
  assert.ok(check > 0 && merge > check, "the re-grant compares before it merges");
  assert.match(dash, /fresh = \(await refetch\(\)\)\.data/);
  assert.match(dash, /checks above that key on `deployed` were then skipped — the `deployed` change refuses here\.\n\s+if \(account\) \{\n\s+const then = sizingBasisOf\(account\);/, "re-read for a page that read no account too");
  const open = readFileSync(join(__dirname, "../app/new/page.tsx"), "utf8");
  assert.match(open, /grantSizedFrom: s\.mode === "live" \? sizingBasisOf\(account\) : null/);
  assert.match(open, /async \(\) => \(await refetchAccount\(\)\)\.data \?\? null/);
});


test("Next up 52: grantDebtUsd refuses when a venue did not say which lender it uses; the same account with an 'aave' venue is sized", () => {
  const unknown = acct({ venues: { venues: [{ debtUsdc: 10_000, kind: "unknown" }], otherDebtUsdc: 10_000, unreadableReason: "venue 0x7777…7777 did not answer" } });
  const g = grantDebtUsd(unknown, 1);
  assert.ok("refused" in g);
  assert.match((g as { refused: string }).refused, /did not say which lender/);
  assert.deepEqual(grantDebtUsd(acct({ venues: { venues: [{ debtUsdc: 10_000, kind: "aave" }], otherDebtUsdc: 0, unreadableReason: null } }), 1), { usd: 10_000 });
});
