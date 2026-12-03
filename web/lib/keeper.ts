/**
 * What the keeper may actually do for you, right now — read from your own
 * account, not asserted by the product.
 *
 * The UI used to promise a four-rung protection ladder beside every position
 * while the grant it asked you to sign could not honour it. Two things made
 * that possible and both are fixed here:
 *
 *   • the grant is now the ONE root call the keeper plans (StrategyRouter
 *     `unwind`) with `allowCallback: true`. Without that flag every keeper
 *     dispatch reverts `NotActivePeripheral` INSIDE the router — the keeper
 *     broadcasts nothing while the position rides to liquidation, and nothing
 *     on the old screen would have told you;
 *   • the grant EXPIRES. A 30-day permission that lapsed on day 31 looked
 *     exactly like a live one. Expiry, the remaining days, the per-token
 *     budgets and what is already spent in this window are all read back and
 *     shown.
 *
 * `describeGrant` is pure so the wording is testable.
 */
import type { Address, Hex } from "viem";
import { HF_LADDER, type HfRung } from "@zyo/shared";
import { BASE_TOKENS } from "./chain";
import { KEEPER_GRANT_PERIOD_S } from "./plan";
import type { AccountRead } from "./reads";

export interface KeeperTokenBudget {
  token: Address;
  symbol: string;
  amountPerPeriod: bigint;
  /** Period-rolled: what the chain would actually refuse against, not a lifetime total. */
  spent: bigint;
}

export interface KeeperGrantRead {
  keeper: Address;
  target: Address;
  selector: Hex;
  active: boolean;
  maxValuePerPeriod: bigint;
  valueSpent: bigint;
  /** Unix seconds. */
  period: number;
  expiry: number;
  periodStart: number;
  allowCallback: boolean;
  tokens: KeeperTokenBudget[];
  readAt: string;
  /** False when the token list or a budget row could not be read: the lines above are then not the whole grant. */
  complete?: boolean;
}

/**
 * The keeper warns and notifies inside this window (`GRANT_EXPIRY_WARN_S`,
 * 7 days, in agent/src/config.ts). The UI turns amber at the same point so the
 * two never disagree about when protection is "about to lapse".
 */
export const GRANT_EXPIRY_WARN_DAYS = 7;

export type KeeperStatusKind =
  | "not-configured"
  | "venue-unsupported"
  | "not-granted"
  | "expired"
  | "cannot-act"
  | "no-budget"
  | "active";

export interface KeeperStatus {
  kind: KeeperStatusKind;
  /** Short label for a chip. */
  label: string;
  /** ONE plain sentence a first-time user can act on. */
  plain: string;
  tone: "good" | "warn" | "crit" | "mute";
  /** Whole days left before the grant expires; null when there is no live grant. */
  daysLeft: number | null;
  /** The rungs this grant can actually be acted on, and the ones it cannot. */
  rungsCovered: HfRung[];
  rungsUncovered: HfRung[];
}

/**
 * The rungs a `StrategyRouter.unwind` grant can serve. `unwind` repays and/or
 * closes, so it covers every rung whose action is repay / de-risk / emergency;
 * `notify` is not an on-chain action at all — nobody signs anything for a
 * warning, and the product must not imply the grant is what produces it.
 */
export const RUNGS_SERVED_BY_UNWIND: readonly HfRung[] = HF_LADDER.filter((r) => r.action !== "notify");
export const RUNGS_NOT_ON_CHAIN: readonly HfRung[] = HF_LADDER.filter((r) => r.action === "notify");

export function describeGrant(
  grant: KeeperGrantRead | null,
  opts: {
    keeperConfigured: boolean;
    nowSeconds: number;
    /**
     * False when the registry points this position's collateral at a venue that does not answer
     * the venue interface the keeper reads (audit wave 2, M-HIGH-2). Outranks a live grant: the
     * permission is real, the protection is not.
     */
    venueSupported?: boolean;
    /**
     * Every token the account's live LP positions can pay out on close. A live pool token with
     * no budget line means the keeper's swap approve is refused and no rung can run — the grant
     * must not be called "active" then (audit wave 2, G-HIGH-1).
     */
    livePoolTokens?: readonly { address: Address; symbol: string }[];
  },
): KeeperStatus {
  const base = { rungsCovered: [] as HfRung[], rungsUncovered: [...RUNGS_SERVED_BY_UNWIND] };
  if (!opts.keeperConfigured) {
    return {
      ...base,
      kind: "not-configured",
      label: "no keeper",
      tone: "mute",
      daysLeft: null,
      plain: "No Oilskin keeper is configured for this site, so nothing watches this position for you. You can always repay or close it yourself from your account.",
    };
  }
  if (opts.venueSupported === false) {
    return {
      ...base,
      kind: "venue-unsupported",
      label: "venue not watched",
      tone: "crit",
      daysLeft: null,
      plain:
        "The lending contract behind this collateral does not answer the venue interface the Oilskin keeper reads, so the keeper cannot see this position and nothing watches it — even if a permission is granted. " +
        "You can always repay or close it yourself from your account.",
    };
  }
  if (!grant || !grant.active) {
    return {
      ...base,
      kind: "not-granted",
      label: "not granted",
      tone: "warn",
      daysLeft: null,
      plain: "You have not given the Oilskin keeper permission to act on this position, so nobody will reduce it for you if your health factor falls. You can grant it at any time, and revoke it at any time.",
    };
  }
  const secondsLeft = grant.expiry - opts.nowSeconds;
  if (secondsLeft <= 0) {
    return {
      ...base,
      kind: "expired",
      label: "expired",
      tone: "crit",
      daysLeft: 0,
      plain: "The permission you gave the Oilskin keeper has expired, so it can no longer act on this position — nobody will reduce it for you if your health factor falls. Grant it again to restore protection.",
    };
  }
  const daysLeft = Math.floor(secondsLeft / 86_400);
  if (!grant.allowCallback) {
    return {
      ...base,
      kind: "cannot-act",
      label: "cannot act",
      tone: "crit",
      daysLeft,
      plain: "The permission on your account is missing the flag the router needs to act back on it, so every keeper attempt would fail on chain and nothing would happen. Grant the permission again from here to fix it.",
    };
  }
  if (grant.tokens.length === 0 || grant.tokens.every((t) => t.amountPerPeriod === 0n)) {
    return {
      ...base,
      kind: "no-budget",
      label: "no budget",
      tone: "crit",
      daysLeft,
      plain: "The keeper has permission but no daily token budget, so any attempt to repay or close would be refused by your own account. Grant the permission again from here to fix it.",
    };
  }
  const budgeted = (addr: string) => grant.tokens.some((g) => g.token.toLowerCase() === addr.toLowerCase() && g.amountPerPeriod > 0n);
  const missing = (opts.livePoolTokens ?? []).filter((t) => t.address.toLowerCase() !== BASE_TOKENS.USDC.address.toLowerCase() && !budgeted(t.address));
  if (missing.length > 0) {
    const names = missing.map((m) => m.symbol).join(" and ");
    return {
      ...base,
      kind: "no-budget",
      label: `no ${names} budget`,
      tone: "crit",
      daysLeft,
      plain: `The keeper's permission has no daily budget for ${names}, which your liquidity position pays out when it closes, so every attempt to reduce or close it would be refused by your own account. Grant the permission again from here to fix it.`,
    };
  }
  return {
    kind: "active",
    label: `active · ${daysLeft} day${daysLeft === 1 ? "" : "s"} left`,
    tone: daysLeft <= GRANT_EXPIRY_WARN_DAYS ? "warn" : "good",
    daysLeft,
    plain:
      `The Oilskin keeper may make one kind of call on your account — reduce or close your positions — until ${new Date(grant.expiry * 1000).toISOString().slice(0, 10)}` +
      `${daysLeft <= GRANT_EXPIRY_WARN_DAYS ? ", which is very soon; re-grant it to keep the protection" : ""}. It cannot open, borrow, sweep, withdraw your loan's collateral or pay anyone but your own account; a change of lending venue by the registry owner waits two days and is shown on this page; and you can revoke it at any time.`,
    rungsCovered: [...RUNGS_SERVED_BY_UNWIND],
    rungsUncovered: [...RUNGS_NOT_ON_CHAIN],
  };
}

/** True when the grant on chain is the one this build asks users to sign. */
export function grantMatchesPlan(grant: KeeperGrantRead | null, expected: { router: Address; selector: Hex; keeper: Address }): boolean {
  if (!grant) return false;
  return (
    grant.active &&
    grant.allowCallback &&
    grant.target.toLowerCase() === expected.router.toLowerCase() &&
    grant.selector.toLowerCase() === expected.selector.toLowerCase() &&
    grant.keeper.toLowerCase() === expected.keeper.toLowerCase()
  );
}

/**
 * Reduction 2 (FLOWS.md §9, 2026-11-23): may an open skip asking for the keeper grant because the account's
 * live one already covers it? Only when ALL hold — anything less and the user is asked, re-sized:
 * - it is the grant this build asks for (`grantMatchesPlan`, no ETH budget) with the same budget window, read in full;
 * - it lapses after the keeper's own warning window (`GRANT_EXPIRY_WARN_DAYS`), not under the new position;
 * - every line this open sizes (`needed`, from the debt AFTER the open) has a line at least as large.
 * A re-grant inside a live period does not refill spend, so a covering grant loses nothing by not being re-signed.
 */
export function grantCoversOpen(
  grant: KeeperGrantRead | null,
  expected: { router: Address; selector: Hex; keeper: Address },
  needed: readonly { token: Address; amountPerPeriod: bigint }[],
  nowSeconds: number,
): boolean {
  if (!grant || !grantMatchesPlan(grant, expected) || grant.complete === false) return false;
  if (grant.maxValuePerPeriod !== 0n) return false;
  if (grant.period !== KEEPER_GRANT_PERIOD_S) return false;
  if (grant.expiry <= nowSeconds + GRANT_EXPIRY_WARN_DAYS * 86_400) return false;
  return needed.every((n) => {
    const have = grant.tokens.find((t) => t.token.toLowerCase() === n.token.toLowerCase());
    return !!have && have.amountPerPeriod >= n.amountPerPeriod;
  });
}

/** What the keeper does at each rung, phrased for someone who has never used DeFi. */
export function rungPlain(rung: HfRung, collateral: string): string {
  switch (rung.action) {
    case "notify":
      return `you are told your position is getting close to trouble — nothing is signed or moved`;
    case "repay":
      return `part of your loan is repaid from what the position has earned`;
    case "derisk":
      return `part of the position is closed and the proceeds repay your loan`;
    case "emergency-unwind":
      return `the position is closed, the loan repaid and your ${collateral} returned to you`;
  }
}

/** `OilskinAccount.MAX_TOKEN_LIMITS` (contracts/src/account/OilskinAccount.sol:73): a grant carries at most 8 lines. */
export const MAX_GRANT_TOKEN_LINES = 8;

/**
 * The account's debt, in USD, that a keeper grant must be sized for — or why it cannot be known. One read for
 * every page that signs a grant (`/new`'s open, the dashboard's re-grant): `account.grant` REPLACES the lines,
 * so a grant sized from a debt read as 0 shrinks the keeper's budget under the real loan (AUDIT-2026-11-22 FS-4).
 * Refused only when a debt figure is actually missing; a price or HF disagreement with every debt read is not.
 */
export function grantDebtUsd(account: AccountRead | null, usdcPriceUsd: number): { usd: number } | { refused: string } {
  if (!account) return { refused: "your account has not been read yet" };
  if (!account.deployed) return { usd: 0 };
  if (!account.aave) return { refused: "the Aave pool did not answer with your debt" };
  const v = account.venues;
  if (v && v.venues.length === 0 && v.unreadableReason) return { refused: `the lending venues could not be read (${v.unreadableReason})` };
  if (v && v.venues.some((x) => x.debtUsdc === null)) return { refused: "a lending venue did not answer with your debt" };
  // Next up 52 (RT-20261124-25): a venue that did not say which lender it uses may be the Aave pool's own book, and its
  // debt would be counted twice — every budget line sized at about twice the loan.
  if (v && v.venues.some((x) => x.kind === "unknown")) return { refused: "a lending venue did not say which lender it uses, so its debt cannot be told apart from the Aave pool's" };
  return { usd: account.aave.totalDebtUsd + (v?.otherDebtUsdc ?? 0) * usdcPriceUsd };
}

/**
 * May a re-grant drop a live line no listed position needs (`mergeGrantLines`' `carryUnlisted = false`)? Only when
 * the chain read of the account's positions is whole (Next up 35, RT-20261124-1): the list was read, every listed
 * id returned its row (`lpUnreadable` null), every row's pool is known, and a configured direct venue's list was
 * not cut off at its scan window (`unstakedOverflow` read, `held <= scanned` — a stranger can send dust NFTs to fill
 * it, so a real position falls off the list). Chain rows only: a pool the indexer cache filled in is not evidence.
 * An incomplete answer only carries the live lines forward at their caps — an unknown pool or a stranger's dust
 * filling the direct window cannot block a re-grant. (An unreadable list or detail row, `lpUnreadable`, is refused
 * separately by both pages before any sizing; a refresh clears a transient failure.)
 */
export function grantSizingComplete(account: AccountRead | null): boolean {
  if (!account) return false;
  if (!account.deployed) return true;
  if (account.lpUnreadable !== null) return false;
  if (!account.lpPositions.every((p) => !!p.pool)) return false;
  if (account.lpDirectConfigured) {
    const o = account.lpDirectOverflow;
    if (!o || o.held > o.scanned) return false;
  }
  return true;
}

/**
 * Next up 130: what a grant's sizing was built from — whether the account exists, its LP ids (engine `e:`, direct
 * `d:`), its debt in USDC (`grantDebtUsd` at a USDC price of 1) and whether that list was whole (`grantSizingComplete`).
 * Null when the debt cannot be known or the position list did not read (`lpUnreadable`): nothing can be compared then.
 */
export interface SizingBasis {
  deployed: boolean;
  lpIds: string[];
  debtUsdc: number;
  complete: boolean;
}
export function sizingBasisOf(account: AccountRead | null): SizingBasis | null {
  if (!account) return null;
  if (account.deployed && account.lpUnreadable !== null && account.lpUnreadable !== undefined) return null;
  const debt = grantDebtUsd(account, 1);
  if ("refused" in debt) return null;
  const lpIds = [...(account.lpPositionIds ?? []).map((id) => `e:${id}`), ...(account.lpPositionIdsDirect ?? []).map((id) => `d:${id}`)].sort();
  return { deployed: account.deployed, lpIds, debtUsdc: debt.usd, complete: grantSizingComplete(account) };
}

/** Interest moves the debt far less than this over the minutes a page is open; a new borrow moves it more. */
export const SIZING_DEBT_DRIFT = { pct: 1, usdc: 1 } as const;

/**
 * Next up 130: did the account change since the read a grant was sized from, in a way that needs a BIGGER grant? A
 * position opened in another tab adds LP ids and debt the stale sizing never saw, and `account.grant` replaces every
 * line — so a re-grant from that sizing would drop or shrink the budget the new position's unwind needs. Names why,
 * or null. A closed position or a repaid loan only needs less and is not a change. `allow` admits this open's own
 * effect when checking again after it landed: up to `newIds` new LP ids and `extraDebtUsdc` more debt.
 */
export function sizingChanged(then: SizingBasis, now: SizingBasis, allow: { newIds: number; extraDebtUsdc: number } = { newIds: 0, extraDebtUsdc: 0 }): string | null {
  if (then.deployed !== now.deployed) return now.deployed ? "your Oilskin account was created (another tab?) since this page read it" : "your Oilskin account could not be found";
  if (then.complete && !now.complete) return "your positions could not all be listed just now";
  const before = new Set(then.lpIds);
  const added = now.lpIds.filter((id) => !before.has(id));
  if (added.length > allow.newIds) {
    const n = added.length - allow.newIds;
    return `${n === 1 ? "a liquidity position was" : `${n} liquidity positions were`} opened on your account since this page read it`;
  }
  const limit = (then.debtUsdc + allow.extraDebtUsdc) * (1 + SIZING_DEBT_DRIFT.pct / 100) + SIZING_DEBT_DRIFT.usdc;
  if (now.debtUsdc > limit) return `your debt rose from ${then.debtUsdc.toFixed(2)} to ${now.debtUsdc.toFixed(2)} USDC since this page read it`;
  return null;
}

/**
 * A re-grant's lines: this sizing wins for every token it lists (sized from the whole debt after the change, so
 * an outdated larger line is not re-signed with a fresh expiry). A live line it does NOT list is carried forward
 * as it is only while the sizing is incomplete (`carryUnlisted`: a position whose pool or token this app cannot
 * read or price) — when every position was sized, an unlisted line serves no position and is dropped. `account.grant` deletes every line it is not given, so a re-grant sized only for the new
 * position would drop the budget another position's unwind needs (TokenNotBudgeted). Past the contract's cap
 * it refuses by name rather than drop a line.
 */
export function mergeGrantLines(
  needed: readonly { token: Address; amountPerPeriod: bigint }[],
  live: readonly KeeperTokenBudget[],
  carryUnlisted = true,
  /**
   * Next up 13: the most this app would set per token (`grantLineCaps`, lower-cased address keys). The live lines
   * are the read RPC's answers, so a carried one is checked against this before the owner re-signs it.
   */
  caps: Readonly<Record<string, bigint>> = {},
): { token: Address; amountPerPeriod: bigint }[] | Error {
  const out = needed.map((l) => ({ ...l }));
  const known = new Map(Object.entries(BASE_TOKENS).map(([sym, t]) => [t.address.toLowerCase(), sym] as const));
  for (const t of carryUnlisted ? live : []) {
    if (out.some((l) => l.token.toLowerCase() === t.token.toLowerCase())) continue;
    if (!(t.amountPerPeriod > 0n)) continue;
    const key = t.token.toLowerCase();
    const sym = known.get(key);
    // A token this app does not know: no position it opens or sizes can need that budget (an unknown pool token's
    // grant is refused outright, `GrantTokenUnknown`), so it is not carried — whatever the read RPC says it holds.
    if (!sym) continue;
    const cap = caps[key];
    if (cap === undefined) {
      return new Error(`your current permission holds a ${sym} budget this app cannot check against a price, so it will not re-sign it`);
    }
    // Carried at most at the cap: the cap is the line this app would size for that token from the whole debt, so
    // a line the read RPC inflated is not re-signed above it, and an honest line sized before a price move or a
    // smaller debt is trimmed to today's figure rather than refusing the re-grant (and letting protection lapse).
    out.push({ token: t.token, amountPerPeriod: t.amountPerPeriod > cap ? cap : t.amountPerPeriod });
  }
  if (out.length > MAX_GRANT_TOKEN_LINES) {
    return new Error(`the keeper would need ${out.length} token budgets for this account's positions, and a grant holds at most ${MAX_GRANT_TOKEN_LINES}`);
  }
  return out;
}

/**
 * RT-20261126-14: the retired keeper addresses from `NEXT_PUBLIC_OILSKIN_RETIRED_KEEPERS` — well-formed addresses only,
 * de-duplicated (case-insensitive), never the current keeper. A malformed entry is dropped and named in `malformed`, so
 * the page can say the list is incomplete rather than read fewer keys than the operator meant.
 */
export function parseRetiredKeepers(raw: string, current: Address | null): { keepers: Address[]; malformed: string[] } {
  const keepers: Address[] = [];
  const malformed: string[] = [];
  const seen = new Set<string>(current ? [current.toLowerCase()] : []);
  for (const part of raw.split(",").map((x) => x.trim()).filter((x) => x !== "")) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(part)) {
      malformed.push(part);
      continue;
    }
    if (seen.has(part.toLowerCase())) continue;
    seen.add(part.toLowerCase());
    keepers.push(part as Address);
  }
  return { keepers, malformed };
}
