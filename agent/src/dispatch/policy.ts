import { encodeFunctionData, type Hex } from "viem";
import { LOAN_DUST_UNITS } from "@zyo/shared";
import { strategyRouterAbi } from "../abi/oilskin.js";
import type { Address } from "../types/evm.js";
import { MAX_UINT256 } from "../types/evm.js";
import { TOPUP_SKIP_COVER_BPS } from "../solana/pair.js";
import { NO_SWAP, type SwapQuote } from "./quote.js";

/**
 * Keeper action policy — pure planning from chain-read inputs to the exact
 * `Call[]` handed to `execAsKeeper`. No I/O here; every number in a plan is
 * read from chain (ids, per-id proceeds, pool prices, balances, the account's
 * own debt) or is a keeper policy fraction.
 *
 * ONE ROOT CALL PER POOL, AND NOTHING ELSE (fix round 1, D5 / audit C-HIGH-1).
 * The plan used to open with a root `SnuggleLpVenue.closeMany`, which the
 * user's single signed `Permission` (target = StrategyRouter, selector =
 * unwind) does not cover, so the dispatcher refused every protective rung and
 * an LP account rode from healthy to HF 0.97 with nothing broadcast.
 * `StrategyRouter.unwind` closes the ids itself through the nested path, so
 * every call the keeper makes is now the one call the user signed for.
 *
 * What each rung does (the only three things the keeper can do on-chain):
 *   repay            — close enough LP VALUE to lift HF to the rung's disarm,
 *                      capped at ⅓ of the account's LP value, then repay every
 *                      USDC the account holds, up to its debt;
 *   derisk           — the same, capped at ⅔;
 *   emergency-unwind — close everything, then repay.
 * Collateral is NEVER withdrawn by the keeper (withdrawAmount = 0): it cannot
 * improve the health factor and it moves the user's principal.
 *
 * SIZED BY VALUE, NOT BY ID COUNT (audit C-MED-2). `positions[i].valueUsdc` is
 * the USDC the router would actually hand back for that id, taken from a real
 * `eth_call` simulation of the same unwind — so "close ⅓" means ⅓ of the
 * position's value, not ⅓ of an arbitrary enumeration order in which the first
 * ids can be dust. A rung that fires, reports success and repays $20 against a
 * $47,700 debt is not a protection.
 *
 * The band is the pool's live sqrtPriceX96 ± bandToleranceBps of PRICE (so
 * ± tolerance/2 on the sqrt), both bounds non-zero, failing closed when the
 * price cannot be read. The swap quote is built from the same live pool price
 * (see quote.ts); `swapMinOut: 1` is not expressible any more and no absolute
 * floor is guessed.
 */

/** Fraction of the account's LP VALUE closed per action, as an exact rational [num, den]. */
export const CLOSE_FRACTION: Readonly<Record<string, readonly [number, number]>> = Object.freeze({
  repay: [1, 3],
  derisk: [2, 3],
  "emergency-unwind": [1, 1],
});

export interface PlannedPosition {
  id: bigint;
  poolId: Hex;
  /**
   * USDC the router would return for this id, from a simulated single-id
   * unwind. `null` when it could not be probed (probe budget spent, or the
   * simulation reverted) — those ids sort last and are only used to make up a
   * shortfall.
   */
  valueUsdc: bigint | null;
  /**
   * True for an id the direct venue staked for this account itself (its own record, `positionsOf`'s staked prefix):
   * a position Oilskin opened. Strangers can mint NFTs to the account but cannot add to that record, so these ids
   * go first in every close, whatever their probe said (RT-20261124-23, review of Next up 32). Also every id the
   * direct venue's mint record names (RT-20261129-11) and every id the engine venue lists (its record is the
   * depositor's only). In a burn plan these, ids the records cannot place, or a pool's probed value covering 95 % of
   * the need, let a pool be the crossing (RT-20261126-20; see `stranger`).
   */
  own?: boolean;
  /**
   * RT-20261126-20 (third bypass; review W8-R2): true when the keeper's records VOUCH that this id is not the account's
   * own — a direct-venue id outside the staked record while the mint record has read the account whole and does not
   * name it. In a burn plan such an id counts only through its probed value, and only when that alone covers 95 % of the
   * need. Absent (and not `own`): the records cannot place it, and it may be the account's own.
   */
  stranger?: boolean;
  /**
   * Next up 70: the books on ONE account. `true` = this id was minted by `openLpOnly` (the cross-chain loop's USDC);
   * `false` = a Base leveraged position's, or an id this router has no loop record for. `undefined` = the router could
   * not be asked (`lpOnlyId` unread, an older deployment): such an id is trusted with neither book and only a burn —
   * whose router side refuses any id without a loop record anyway — may name it, so a wrong guess is a refusal, never
   * a spend of the other book.
   */
  lpOnly?: boolean;
}

export interface PoolInfo {
  /** Live pool price; 0 / missing = unreadable ⇒ the plan fails closed. */
  sqrtPriceX96: bigint;
  /** Quote for the pool's non-USDC leg, or NO_SWAP when the pool is USDC-only. */
  swap: SwapQuote;
  /** True when the pool has a non-USDC leg that will need swapping. */
  needsSwap: boolean;
  /**
   * RT-20261128-15: why no quote the router accepts exists at this pool's live price (`QuoteUnpriceableError`), when
   * that is why `swap` is empty. A plan that needs this pool is then a held refusal (a wait), not a counted one.
   */
  quoteHeld?: string;
}

export interface PlanInput {
  account: Address;
  action: string;
  collateralAsset: Address;
  router: Address;
  /** Every LP id the account owns, with the pool it lives in and its probed value. */
  positions: PlannedPosition[];
  /** Per-poolId price + swap quote, read this dispatch. */
  pools: Map<Hex, PoolInfo>;
  /** Idle USDC in the account (repaid by the same call, before anything is closed). */
  idleUsdc: bigint;
  /**
   * USDC that must reach the debt to lift HF to the rung's disarm, from the
   * live valuation. `null` when it cannot be derived — the fraction alone then
   * sizes the action.
   */
  usdcNeeded: bigint | null;
  bandToleranceBps: number;
  /** Unix seconds, read from the chain head (never the host clock). */
  nowS: bigint;
  txDeadlineS: number;
  /**
   * False = close only, repay nothing. Used by the VALUE PROBE, which
   * simulates a single-id close to learn what that id is worth; a probe must
   * not carry a repay leg it does not intend to measure. Defaults to true.
   */
  repay?: boolean;
  /**
   * Next up 70: the book this plan is for, read from whose LP the account holds (`readLpState`). `"loop"` = the
   * cross-chain loop (ids `openLpOnly` minted); `"base"` = Base leveraged positions; absent or `"none"` = unknown or
   * empty, the pre-feature shape, in which every id counts. A plan for one book never names the other's ids.
   */
  book?: "base" | "loop" | "none";
}

export interface KeeperCall {
  target: Address;
  value: bigint;
  data: Hex;
  /**
   * Peripheral opt-in on the `Call` tuple. The account IGNORES this on the
   * keeper path and reads `Permission.allowCallback` from the grant instead,
   * so the keeper always sends false and the dispatcher checks the grant.
   */
  callback: boolean;
}

export interface GrantNeeded {
  target: Address;
  selector: Hex;
}

export type Plan =
  | {
      kind: "CALLS";
      calls: KeeperCall[];
      closeIds: bigint[];
      grantsNeeded: GrantNeeded[];
      /** What the plan expects the closes to return, for the log and the escalation. */
      expectedProceedsUsdc: bigint | null;
      sizing: "value" | "count" | "mixed";
      /** Ids the selection wanted but this transaction leaves for a later tick (`MAX_CLOSE_IDS_PER_TX`, RT-20261124-23). */
      leftOver: number;
    }
  | { kind: "NOTHING"; reason: string }
  /** `held` (RT-20261128-15): only the pool's price moving clears it — the dispatcher answers a wait, told at once. */
  | { kind: "REFUSE"; reason: string; held?: boolean };

const BPS = 10_000n;

/** Integer sqrt (floor). */
export function isqrt(n: bigint): bigint {
  if (n < 0n) throw new RangeError("isqrt of negative");
  if (n < 2n) return n;
  let x = n;
  let y = (x + 1n) / 2n;
  while (y < x) {
    x = y;
    y = (x + n / x) / 2n;
  }
  return x;
}

/** `MAX_BAND_BPS` of both LP venues (contracts/src/venues/*LpVenue.sol), pinned to the source by test. */
export const VENUE_MAX_BAND_BPS = 2500n;

/** Band on sqrtPrice for a ± `tolBps` band on PRICE: sqrtP × sqrt(1 ∓ tol). */
export function bandFor(sqrtPriceX96: bigint, tolBps: number): { minSqrtPriceX96: bigint; maxSqrtPriceX96: bigint } {
  if (sqrtPriceX96 <= 0n) throw new RangeError("sqrtPrice must be > 0");
  if (!(tolBps > 0) || tolBps >= 10_000) throw new RangeError("tolBps must be in (0, 10000)");
  const t = BigInt(tolBps);
  // sqrt((BPS ∓ t)/BPS) scaled by 1e9 for precision.
  const scale = 1_000_000_000n;
  const lo = isqrt(((BPS - t) * scale * scale) / BPS);
  const hi = isqrt(((BPS + t) * scale * scale) / BPS) + 1n; // round the upper bound up
  const min = (sqrtPriceX96 * lo) / scale;
  const max = (sqrtPriceX96 * hi) / scale;
  if (min <= 0n || max <= min) throw new RangeError("degenerate band");
  // Both LP venues refuse max/min above (1 + MAX_BAND_BPS) on the SQRT price (`BandTooWide`, MAX_BAND_BPS = 2500
  // in SlipstreamLpVenue and SnuggleLpVenue): about ±21.95 % on price. A wider band can only revert, so it is
  // refused here by name rather than simulated (AUDIT-2026-11-22, KB-4).
  if (max * BPS > min * (BPS + VENUE_MAX_BAND_BPS)) throw new RangeError(`band of ±${tolBps} bps on price is wider than the venues accept (max/min ≤ 1 + ${VENUE_MAX_BAND_BPS} bps on the sqrt price)`);
  const U160 = (1n << 160n) - 1n;
  if (max > U160) throw new BandUnpriceableError("band exceeds uint160");
  return { minSqrtPriceX96: min, maxSqrtPriceX96: max };
}

/**
 * RT-20261128-15 (triage bypass d4d8188): the band's top is past uint160 — the pool trades within the band's width of
 * MAX_TICK, a price no band (and no quote) the router accepts exists at. Only the price moving back clears it.
 */
export class BandUnpriceableError extends RangeError {
  constructor(message: string) {
    super(message);
    this.name = "BandUnpriceableError";
  }
}

/**
 * The band and swap for closing one pool's ids, or the refusal. The quote is checked BEFORE the band (RT-20261128-15,
 * triage bypass d4d8188): near MAX_TICK the band's arithmetic throws too, and a price the router cannot quote at is a
 * held refusal (a wait, told at once) — never a counted one that abandons a rung other than the last resort. A band
 * past uint160 is the same price, and is held the same way; any other pool the keeper cannot band or quote is counted.
 */
function poolBand(poolId: Hex, info: PoolInfo, tolBps: number): { band: { minSqrtPriceX96: bigint; maxSqrtPriceX96: bigint } } | { refuse: Plan } {
  if (info.needsSwap && (info.swap.quotedIn === 0n || info.swap.quotedOut === 0n)) {
    // The router will swap this pool's non-USDC leg to USDC and the adapter reverts ZeroQuote on an unpriced quote.
    // Refuse rather than send a transaction that cannot succeed, or (worse) an unbounded swap.
    if (info.quoteHeld) return { refuse: { kind: "REFUSE", held: true, reason: `pool ${poolId} trades at a price the router cannot accept any keeper quote at (${info.quoteHeld})` } };
    return { refuse: { kind: "REFUSE", reason: `pool ${poolId} needs a swap quote and none could be built — refusing to swap unpriced` } };
  }
  try {
    return { band: bandFor(info.sqrtPriceX96, tolBps) };
  } catch (e) {
    if (e instanceof BandUnpriceableError) return { refuse: { kind: "REFUSE", held: true, reason: `pool ${poolId} trades at a price the router cannot accept any keeper band at (${e.message})` } };
    return { refuse: { kind: "REFUSE", reason: `cannot build price band for ${poolId}: ${(e as Error).message}` } };
  }
}

/**
 * The most LP position ids one keeper transaction closes (RT-20261124-23, Next up 32). Anyone can mint dust
 * positions to any account, and every id is a full close (gauge withdraw, decrease, collect, burn); the whole plan is
 * ONE `execAsKeeper`, so with no bound 512 stranger ids put the last resort past Base's per-transaction gas limit
 * and it could never be sent. The bound and how it was derived: VERIFIED-BASE-FACTS Addendum 33 (Base enforces
 * 2^24 gas per transaction since Azul; the measured close of one staked Aero position, the higher of the two
 * toolchains' readings, 542,478 gas per id — 18 until CI's first run measured it, 2026-11-30). Ids beyond it are closed on
 * a later tick, if the rung is still armed; the most valuable go first.
 */
export const MAX_CLOSE_IDS_PER_TX = 15;

/** ceil(n × num/den) in integer arithmetic — the COUNT fallback when no id could be valued. */
export function closeCount(n: number, action: string): number {
  const frac = CLOSE_FRACTION[action];
  if (frac === undefined) throw new RangeError(`no close policy for action ${action}`);
  if (!Number.isInteger(n) || n <= 0) return 0;
  const [num, den] = frac;
  return Math.min(n, Math.floor((n * num + den - 1) / den));
}

/** ceil(v × num/den) for a bigint value. */
function fractionOf(v: bigint, [num, den]: readonly [number, number]): bigint {
  const n = BigInt(num);
  const d = BigInt(den);
  return (v * n + d - 1n) / d;
}

export interface Selection {
  ids: PlannedPosition[];
  /** "mixed": valued ids by value, then a count share of the ids that could not be valued (KB-2). */
  sizing: "value" | "count" | "mixed";
  /**
   * Σ of the selected ids' probed values; under "mixed" a LOWER BOUND (the unvalued ids are not in it); null under
   * the count fallback, when nothing could be valued.
   */
  expectedProceedsUsdc: bigint | null;
  /** Ids the rung wanted that this transaction leaves out: past `MAX_CLOSE_IDS_PER_TX`. */
  leftOver: number;
}

/** The first `MAX_CLOSE_IDS_PER_TX` of an ordered selection, and how many were cut. */
function capped(ids: PlannedPosition[]): { ids: PlannedPosition[]; leftOver: number } {
  return ids.length > MAX_CLOSE_IDS_PER_TX ? { ids: ids.slice(0, MAX_CLOSE_IDS_PER_TX), leftOver: ids.length - MAX_CLOSE_IDS_PER_TX } : { ids, leftOver: 0 };
}

/**
 * The account's own staked ids first; then the largest probed value first, an unprobed id after every positive one,
 * an id probed at exactly 0 last; ties keep enumeration order (sort is stable). A 0 is never dropped: a real position
 * probes at 0 when the router keeps its unsellable leg (`KeeperLegKept`) or every close in it failed, and a stranger's
 * 1-unit dust would otherwise be the reason it was left open (review of Next up 32, F1).
 */
function rank(p: PlannedPosition, burn: boolean): bigint {
  if (p.valueUsdc === null) return -1n;
  if (p.valueUsdc === 0n) return -2n;
  // RT-20261129-10 (founder, 2026-11-29): in a BURN plan a probed value too small to carry any fee under the router's
  // cap (`unfeeable`) ranks after the unprobed ids AND after a 0 (a real position whose unsellable leg the router kept
  // probes at 0; a stranger's 3-unit dust is known worthless).
  if (burn && unfeeable(p.valueUsdc)) return -3n;
  return p.valueUsdc;
}
const byValueFor = (burn: boolean) => (a: PlannedPosition, b: PlannedPosition): number => {
  const av = rank(a, burn);
  const bv = rank(b, burn);
  return bv > av ? 1 : bv < av ? -1 : 0;
};
/** The account's own ids first, then by value: the last resort's order. */
const byOwnThenValueFor = (burn: boolean) => (a: PlannedPosition, b: PlannedPosition): number => {
  const ao = a.own === true ? 1 : 0;
  const bo = b.own === true ? 1 : 0;
  return ao !== bo ? bo - ao : byValueFor(burn)(a, b);
};

/**
 * `StrategyRouter.MAX_CCTP_FEE_BPS` (`StrategyRouter.sol:63`, pinned by `policy-burn-fee-cap.test.ts`): the router
 * refuses a `closeLpAndBurn` whose `maxFee` is above this share of what that call burns.
 */
export const MAX_CCTP_FEE_BPS = 100n;
/** The router's cap on `maxFee` for a burn of `burned` (floor, as the router computes it). */
export function routerFeeCap(burned: bigint): bigint {
  return (burned * MAX_CCTP_FEE_BPS) / BPS;
}
/** A burn of `v` can carry no fee at all under the router's cap (under 100 units). */
function unfeeable(v: bigint): boolean {
  return v > 0n && routerFeeCap(v) === 0n;
}
/**
 * The cap for a rung that is SHORT (what could be valued does not cover the need, so KB-2 adds a share of the unvalued
 * ids): the account's own ids first; then, when the rest does not fit, the valued ids (largest first) and the unvalued
 * share each keep at least half of the room left, and either fills what the other leaves. Cut purely in order, a
 * dozen ids of a stranger's 1-unit dust could push out an unvalued id that is the real position behind a failed probe
 * (KB-2, found when the cap went from 18 to 15, 2026-11-30); cut the other way, a flood of unprobed dust could push
 * out a valued real position. When everything fits, the order is the value loop's, then the share, as before.
 */
function cappedShort(valuedChosen: PlannedPosition[], share: PlannedPosition[]): { ids: PlannedPosition[]; leftOver: number } {
  const all = [...valuedChosen, ...share];
  if (all.length <= MAX_CLOSE_IDS_PER_TX) return { ids: ownFirst(all), leftOver: 0 };
  const own = all.filter((p) => p.own === true);
  const a = valuedChosen.filter((p) => p.own !== true);
  const b = share.filter((p) => p.own !== true);
  const room = Math.max(0, MAX_CLOSE_IDS_PER_TX - own.length);
  const takeB = Math.min(b.length, Math.max(Math.floor(room / 2), room - a.length));
  const takeA = Math.min(a.length, room - takeB);
  const ids = [...own.slice(0, MAX_CLOSE_IDS_PER_TX), ...a.slice(0, takeA), ...b.slice(0, takeB)];
  return { ids, leftOver: all.length - ids.length };
}

/** The account's own ids first, everything else in the order it came (stable). */
function ownFirst(ids: PlannedPosition[]): PlannedPosition[] {
  return [...ids.filter((p) => p.own === true), ...ids.filter((p) => p.own !== true)];
}

/**
 * Choose which ids to close.
 *
 *   • the most severe action (fraction 1/1) always closes everything;
 *   • otherwise the target is `min(fraction of total LP value, USDC still
 *     needed to reach the rung's disarm after the idle balance is repaid)`,
 *     and the ids are taken largest-value first until the target is met.
 *
 * Taking the minimum is what stops a crash-replay from compounding (audit
 * C-MED-1): after a lost transaction that already repaid, the live valuation
 * needs less, so the replay closes less — instead of another ⅓ of whatever is
 * left. Taking the LARGEST ids first is what stops a rung from firing on dust,
 * reporting CONFIRMED and latching (audit C-MED-2).
 */
export function selectIds(
  positions: readonly PlannedPosition[],
  action: string,
  usdcNeeded: bigint | null,
  idleUsdc: bigint,
  /** A burn plan (RT-20261129-10): unfeeable probed values rank after the unprobed ids. */
  burn = false
): Selection {
  const byValue = byValueFor(burn);
  const byOwnThenValue = byOwnThenValueFor(burn);
  const frac = CLOSE_FRACTION[action];
  if (frac === undefined) throw new RangeError(`no close policy for action ${action}`);
  if (positions.length === 0) return { ids: [], sizing: "value", expectedProceedsUsdc: 0n, leftOver: 0 };
  const inPlay = [...positions];
  // RT-20261129-10, review F1/F2: in a burn plan unfeeable dust is not "valued" — it never takes the value loop's share
  // (where a zero-probed real position would lose its place to it) and is listed once, with the unvalued.
  const isDust = (p: PlannedPosition) => burn && p.valueUsdc !== null && unfeeable(p.valueUsdc);

  // The last resort closes the position, not a slice of it — at most MAX_CLOSE_IDS_PER_TX ids in one transaction
  // (RT-20261124-23), the account's own staked positions first, then by probed value.
  if (frac[0] === frac[1]) {
    const { ids, leftOver } = capped([...inPlay].sort(byOwnThenValue));
    // What is known is a lower bound on what the close returns. It used to become null — and a burn's fee bound
    // sized from null is 1 unit, which Circle downgrades from Fast to Standard on an emergency (KB-3).
    const known = ids.reduce((a, p) => a + (p.valueUsdc ?? 0n), 0n);
    const anyKnown = ids.some((p) => p.valueUsdc !== null);
    const allKnown = ids.every((p) => p.valueUsdc !== null);
    return { ids, sizing: allKnown ? "value" : anyKnown ? "mixed" : "count", expectedProceedsUsdc: anyKnown ? known : null, leftOver };
  }

  const valued = inPlay.filter((p) => p.valueUsdc !== null && p.valueUsdc > 0n && !isDust(p));
  if (valued.length === 0) {
    // Nothing could be valued: fall back to the id COUNT, in enumeration order,
    // and say so — the caller logs `sizing` so a fleet-wide fallback is visible.
    const k = closeCount(inPlay.length, action);
    // (in a burn plan, by the burn order: unprobed, 0, then unfeeable dust — RT-20261129-10, review F1)
    const { ids, leftOver } = capped(ownFirst(burn ? [...inPlay].sort(byValue) : inPlay).slice(0, k));
    return { ids, sizing: "count", expectedProceedsUsdc: null, leftOver };
  }

  // by value alone: the loop below stops at the first unprobed id, so every valued id must come before it
  const sorted = inPlay.filter((p) => !isDust(p)).sort(byValue);
  const totalValue = sorted.reduce((acc, p) => acc + (p.valueUsdc ?? 0n), 0n);
  const cap = fractionOf(totalValue, frac);
  const need = usdcNeeded === null ? cap : usdcNeeded > idleUsdc ? usdcNeeded - idleUsdc : 0n;
  const target = need < cap ? need : cap;

  const chosen: PlannedPosition[] = [];
  let acc = 0n;
  for (const p of sorted) {
    if (p.valueUsdc === null) break; // unvalued ids are handled below, never as "worth nothing"
    if (acc >= target) break;
    chosen.push(p);
    acc += p.valueUsdc;
  }
  // KB-2 (AUDIT-2026-11-22). The cap and the target are sums over the ids that COULD be valued, so the loop above
  // always stopped before reaching an unvalued one: with the valuable id behind a failed probe (or past the probe
  // budget) the rung closed dust, reported CALLS and latched — C-MED-2 back through the side door. When what is
  // known does not cover the need, the rung's own share of the unvalued ids is closed too, by COUNT, in
  // enumeration order, and the plan says so.
  const unvalued = inPlay.filter((p) => p.valueUsdc === null || p.valueUsdc === 0n || isDust(p));
  const short = usdcNeeded === null ? true : acc < need;
  if (short && unvalued.length > 0) {
    // the account's own ids among them first: a stranger's ids cannot take their share (review of Next up 32, F2)
    // in a burn plan, within them: unprobed, then 0, then unfeeable dust (RT-20261129-10; founder 2026-11-29), the order
    // kept within each; an unwind keeps them as they came (review F3)
    const share = ownFirst(burn ? [...unvalued].sort(byValue) : unvalued);
    const taken = share.slice(0, closeCount(share.length, action)).filter((p) => !chosen.includes(p));
    // own ids first in the transaction, so the cap can only cut a stranger's; the rest split fairly (`cappedShort`)
    // when the need is known — with no need (`usdcNeeded` null) the rung is "short" by definition and the value order
    // stands, so a stranger's unprobed ids cannot take half the room from valued ones (review of the cap's 15, Low)
    const { ids, leftOver } = usdcNeeded === null ? capped(ownFirst([...chosen, ...taken])) : cappedShort(chosen, taken);
    return { ids, sizing: "mixed", expectedProceedsUsdc: ids.reduce((a, p) => a + (p.valueUsdc ?? 0n), 0n), leftOver };
  }
  const { ids, leftOver } = capped(ownFirst(chosen));
  return { ids, sizing: "value", expectedProceedsUsdc: ids.reduce((a, p) => a + (p.valueUsdc ?? 0n), 0n), leftOver };
}

/** The burn's fraction of LP value per rung: the same shares as the single-chain rungs (BUILD-PLAN D6 / A5.2). */
export const BURN_FRACTION: Readonly<Record<string, readonly [number, number]>> = Object.freeze({
  "burn-derisk": [2, 3],
  "burn-emergency": [1, 1],
});

export interface BurnPlanInput {
  account: Address;
  /** "burn-derisk" | "burn-emergency". */
  action: string;
  router: Address;
  positions: PlannedPosition[];
  pools: Map<Hex, PoolInfo>;
  idleUsdc: bigint;
  /** USDC (base units) that must ARRIVE on Solana; null = the fraction alone sizes the closes. */
  usdcNeeded: bigint | null;
  /** Bound on Circle's fee, bps of the amount burned (their Fast minimum Base → Solana: 1.3 bp, 2026-09-12). */
  maxFeeBps: number;
  /** 1000 = Fast Transfer, 2000 = Standard. */
  minFinalityThreshold: number;
  bandToleranceBps: number;
  nowS: bigint;
  txDeadlineS: number;
  /**
   * The VALUE PROBE (`probeValues`): plan exactly these ids, whoever they belong to — the probe is a simulation that
   * learns what an id returns and is never sent. A real burn never sets it (RT-20261126-20, third bypass).
   */
  probe?: boolean;
  /** Next up 70: the book (see `PlanInput.book`). A burn names only the loop's ids; `"loop"` trusts every id still. */
  book?: PlanInput["book"];
}

/** `needed` grossed up for a fee of `maxFeeBps` taken at delivery: the burn that still delivers `needed`. */
export function grossForFee(needed: bigint, maxFeeBps: number): bigint {
  if (needed <= 0n) return 0n;
  const den = BPS - BigInt(Math.max(0, Math.floor(maxFeeBps)));
  if (den <= 0n) throw new RangeError("maxFeeBps must be below 10000");
  return (needed * BPS + den - 1n) / den;
}

/**
 * The cross-chain rung action for a paired account (SOLANA-ARCHITECTURE §14.6–14.7): close enough LP VALUE
 * on Base to deliver `usdcNeeded` to the Solana debt after Circle's fee — capped at the rung's fraction — and
 * burn everything the close produced plus the idle balance through `StrategyRouter.closeLpAndBurn` — ONE pool per
 * transaction (RT-20261126-27: each call sends its own CCTP message, and a receipt carrying two was never delivered);
 * the other pools are left over for later ticks. The destination is never a parameter: the router burns only to the recipient the OWNER recorded.
 * `maxFee` is a bound on Circle's fee sized from the expected proceeds, one unit up, so a smaller-than-expected
 * close still passes the router's `maxFee < amount` check unless it collapsed by 1 − maxFeeBps.
 */
export function planBurn(input: BurnPlanInput): Plan {
  const fraction = BURN_FRACTION[input.action];
  if (!fraction) return { kind: "REFUSE", reason: `unknown burn action ${input.action}` };
  const grossNeeded = input.usdcNeeded === null ? null : grossForFee(input.usdcNeeded, input.maxFeeBps);
  // RT-20261126-20: a burn opens a crossing, and while it is in flight every later firing of the rung waits on it
  // (bridgeDecision) — so one that cannot answer the rung is worse than none. Which pools may be the crossing is decided
  // FIRST, over every id the account holds in each pool, and the ids are then chosen among those pools only (review
  // W8-R1: chosen by value first, a stranger's large id in another pool met burn-derisk's target alone, the account's own
  // id was never chosen, and the plan fell through to NOTHING). A pool may be the crossing when
  //   (i) an id in it that may be the account's own — `own` (the direct venue's staked or mint record, or the engine
  //       venue's list), or one the records cannot yet place (not `stranger`: the mint record cannot vouch for the
  //       account, review W8-R2) — is unprobed or known to carry a fee under the router's cap, with no floor on its value
  //       (a real position smaller than the need still crosses: Next up 107, RT-20261126-27's later pools); or
  //  (ii) the pool's PROBED value alone covers D29's TOPUP_SKIP_COVER_BPS (95 %) of what delivers the need after Circle's
  //       fee — the line the idle-only rule below uses (with no need given: that it can carry a fee at all, as for idle
  //       USDC; the Solana dispatcher always gives one, only a probe and the unit tests do not).
  // A `stranger`'s unprobed id counts as nothing (third bypass, 1f02c85): a flood past the probe budget no longer makes
  // its pool the crossing, nor does a 100-unit NFT (a fee cap of 1) for a 3,000 USDC rung. The probe (`probe`) plans its
  // one id whoever it belongs to: a simulation, never sent.
  const feeable = (p: PlannedPosition) => p.valueUsdc !== null && p.valueUsdc > 0n && !unfeeable(p.valueUsdc);
  // Next up 70: a crossing closes the LOOP's LP. On the loop's account every id is a candidate — the record can be lost
  // to an engine re-key (item 10's H1), and an id recorded a Base position's here is either a stray the record cannot
  // explain or a Base position the item-10 debt gate below already refuses while any Base debt lives. On any other
  // account only an id RECORDED as the loop's is named; no record (`undefined`) is not proof, so on a bookless plan it
  // stays a candidate and the chain's gate decides.
  const loopBook = input.positions.filter((p) => (input.book === "loop" || (input.book === undefined && p.lpOnly !== false) ? true : p.lpOnly === true));
  const heldIn = new Map<Hex, PlannedPosition[]>();
  for (const p of loopBook) heldIn.set(p.poolId, [...(heldIn.get(p.poolId) ?? []), p]);
  const known = (ps: readonly PlannedPosition[]) => ps.reduce((a, p) => a + (p.valueUsdc !== null && p.valueUsdc > 0n ? p.valueUsdc : 0n), 0n);
  const mayBeCrossing = (ps: readonly PlannedPosition[]) =>
    input.probe === true ||
    ps.some((p) => (p.own === true || p.stranger !== true) && (p.valueUsdc === null || feeable(p))) ||
    (grossNeeded !== null ? known(ps) * BPS >= grossNeeded * BigInt(TOPUP_SKIP_COVER_BPS) : ps.some(feeable));
  const open = new Set([...heldIn].filter(([, ps]) => mayBeCrossing(ps)).map(([pool]) => pool));
  const shut = [...heldIn].filter(([pool]) => !open.has(pool));
  let selection: Selection;
  try {
    // selectIds keys the fraction by action name: map the burn's onto the single-chain names it mirrors.
    // Next up 70: the chosen ids come from the OPEN pools' ids of the loop's book only (as `loopBook` above).
    const loopAdmits = (p: PlannedPosition) => {
      if (input.book === "loop") return true;
      if (input.book === undefined) return p.lpOnly !== false;
      return p.lpOnly === true;
    };
    selection = selectIds(input.positions.filter((p) => open.has(p.poolId) && loopAdmits(p)), input.action === "burn-emergency" ? "emergency-unwind" : "derisk", grossNeeded, input.idleUsdc, true);
  } catch (e) {
    return { kind: "REFUSE", reason: (e as Error).message };
  }
  // What the shut pools hold, for the refusal: never "dust" by default — a shut pool may hold a stranger's large ids.
  const lp =
    shut.length === 0
      ? "no LP value to close, and"
      : `no LP position that can be the crossing (${shut.map(([pool, ps]) => `pool ${pool}: ids ${ps.map((p) => p.id).join(", ")}, known value ${known(ps)} base units`).join("; ")} — none is the account's own and unprobed or able to carry a fee, and none covers ${TOPUP_SKIP_COVER_BPS / 100} % of the need on its own), and`;
  if (selection.ids.length === 0 && input.idleUsdc === 0n) {
    return { kind: "NOTHING", reason: `${lp} no idle USDC to burn — only the owner can add USDC on Base` };
  }
  // Next up 70: the loop's ids are the crossing's only candidates on an account that is not the loop's, so a burn that
  // can name ONLY Base ids has nothing to do and says so (the Base keeper protects those positions).
  if (selection.ids.length === 0 && loopBook.length === 0 && input.positions.length > 0) {
    return {
      kind: "NOTHING",
      reason: `the account's ${input.positions.length} LP id(s) are Base leveraged position(s), not the cross-chain loop's: a crossing is the loop's LP only — the Base keeper protects those`,
    };
  }
  const byPool = new Map<Hex, bigint[]>();
  const poolValue = new Map<Hex, bigint>();
  for (const p of selection.ids) {
    const arr = byPool.get(p.poolId) ?? [];
    arr.push(p.id);
    byPool.set(p.poolId, arr);
    poolValue.set(p.poolId, (poolValue.get(p.poolId) ?? 0n) + (p.valueUsdc ?? 0n));
  }
  // Every chosen pool may be the crossing; the largest summed probed value goes first (an unprobed id counts 0).
  const pools = [...byPool.keys()].sort((a, b) => {
    const av = poolValue.get(a) ?? 0n;
    const bv = poolValue.get(b) ?? 0n;
    return bv > av ? 1 : bv < av ? -1 : 0;
  });
  // A burn of idle USDC alone (no pool may be the crossing) is planned only when the idle USDC covers at least
  // TOPUP_SKIP_COVER_BPS (D29, 95 %) of what delivers the need after Circle's fee, or, with no need given, when it can
  // carry a fee under the router's cap at all (`unfeeable`). Anything less is NOTHING: the Base leg is refused and the
  // Solana side answers the rung (reserve, keeper-funded sale) the same tick (CC-2).
  // Review of 935d258: the full grossed-up need as the floor left 99 % of it unused on Base whenever the Solana side
  // had no reserve and no sale allowance. D29 is the founder's line for this same question — is USDC the Account already
  // holds near enough to a rung's need to be the answer rather than another route (there, a crossing or a ZEC sale;
  // here, the reserve or a sale) — so it is reused, not a new number.
  // Triage bypass a79f537: a stranger's dust LP NFT sent to an LP-less account was selected, burned with maxFee 0 and
  // became the crossing; an id probed too small to carry any fee (`unfeeable`) or at 0 never opens its pool (above).
  if (pools.length === 0) {
    if (grossNeeded !== null && input.idleUsdc * BPS < grossNeeded * BigInt(TOPUP_SKIP_COVER_BPS)) {
      return { kind: "NOTHING", reason: `${lp} the ${input.idleUsdc} idle USDC base units on Base cover under ${TOPUP_SKIP_COVER_BPS / 100} % of the ${grossNeeded} that delivers the ${input.usdcNeeded} the rung needs after Circle's fee — not worth a crossing; the Solana side answers` };
    }
    if (grossNeeded === null && (input.idleUsdc === 0n || unfeeable(input.idleUsdc))) {
      return { kind: "NOTHING", reason: `${lp} ${input.idleUsdc} idle USDC base units is too little to carry any fee under the router's cap — not worth a crossing` };
    }
  }
  const deadline = input.nowS + BigInt(input.txDeadlineS);
  // KB-1 (AUDIT-2026-11-22). The router checks `maxFee` against EACH call's own burn (`burnAmount = max` burns
  // the balance that call leaves: the idle USDC and the first pool's proceeds in the first call, one pool's in
  // each after it), and refuses a bound above 1 % of it. One bound sized from the TOTAL was therefore too large
  // for any pool under maxFeeBps / 100 of the whole — 2 % at 2 bp — and that one call reverted the batch, on every
  // retry. Each call now carries the bound for what it is expected to burn.
  const bps = BigInt(Math.max(0, Math.floor(input.maxFeeBps)));
  // RT-20261129-10 (founder, 2026-11-29): and never above the router's own cap for that expected burn — a bound the
  // router refuses reverts the whole batch on every retry (`MaxFeeTooLarge`). 0 is Circle's Standard transfer (its
  // minimum fee at finality 2000 is 0; a Fast request under the fee is degraded to Standard, VERIFIED-SOLANA-FACTS
  // Addendum 5). A probe (expected 0) therefore sends 0 and passes the router's checks for a burn of any size.
  const feeFor = (expected: bigint) => {
    const want = (expected * bps + BPS - 1n) / BPS + 1n;
    const cap = routerFeeCap(expected);
    return want < cap ? want : cap;
  };
  const burnCall = (positionIds: bigint[], band: { minSqrtPriceX96: bigint; maxSqrtPriceX96: bigint }, swap: SwapQuote, maxFee: bigint): KeeperCall => ({
    target: input.router,
    value: 0n,
    callback: false,
    data: encodeFunctionData({
      abi: strategyRouterAbi,
      functionName: "closeLpAndBurn",
      args: [{ positionIds, band, swap, burnAmount: MAX_UINT256, maxFee, minFinalityThreshold: input.minFinalityThreshold, deadline }],
    }),
  });
  const calls: KeeperCall[] = [];
  const closeIds: bigint[] = [];
  for (const poolId of pools) {
    const info = input.pools.get(poolId);
    if (info === undefined || info.sqrtPriceX96 <= 0n) return { kind: "REFUSE", reason: `pool ${poolId} sqrtPrice unreadable or zero — refusing to close without a price band` };
    const gate = poolBand(poolId, info, input.bandToleranceBps);
    if ("refuse" in gate) return gate.refuse;
    const band = gate.band;
    const ids = byPool.get(poolId)!;
    closeIds.push(...ids);
    const expected = (poolValue.get(poolId) ?? 0n) + (calls.length === 0 ? input.idleUsdc : 0n);
    calls.push(burnCall(ids, band, info.needsSwap ? info.swap : NO_SWAP, feeFor(expected)));
    // RT-20261126-27 (Next up 42): ONE pool per burn transaction. Each closeLpAndBurn sends its own CCTP message, and a
    // receipt carrying two was never confirmed, attested or delivered. The other pools' ids are left over — the capped
    // re-arm (Next up 107) answers them on later ticks, each its own crossing.
    break;
  }
  if (calls.length === 0) calls.push(burnCall([], { minSqrtPriceX96: 1n, maxSqrtPriceX96: 2n }, NO_SWAP, feeFor(input.idleUsdc)));
  const selector = calls[0].data.slice(0, 10) as Hex;
  const firstPool = closeIds.length > 0 ? pools[0] : undefined;
  // Counted in whole transactions' worth of ids (review of Next up 42, M2): the capped re-arm allows ⌈first leftover /
  // MAX_CLOSE_IDS_PER_TX⌉ free sends, and every remaining pool now needs a send of its own.
  // A pool that cannot be the crossing is never chosen, so never left over (review of 9cb19e9, W8-R1).
  const otherIds = pools.slice(firstPool === undefined ? 0 : 1).reduce((n, p) => n + Math.ceil((byPool.get(p)?.length ?? 0) / MAX_CLOSE_IDS_PER_TX) * MAX_CLOSE_IDS_PER_TX, 0);
  const expectedProceedsUsdc = firstPool === undefined ? selection.expectedProceedsUsdc : (poolValue.get(firstPool) ?? 0n) + input.idleUsdc;
  return { kind: "CALLS", calls, closeIds, grantsNeeded: [{ target: input.router, selector }], expectedProceedsUsdc, sizing: selection.sizing, leftOver: selection.leftOver + otherIds };
}

/**
 * Next up 70: may a plan for `book` name `p`?
 *   · `"base"`: only ids KNOWN to be Base positions (an unplaced id is trusted with neither book).
 *   · `"loop"`: only ids that are the loop's, or that the router could not place (the chain refuses a wrong one).
 *   · `"none"`/absent: no split — the pre-feature shape every direct planner fixture was written against.
 */
function bookAdmits(book: PlanInput["book"], p: PlannedPosition): boolean {
  if (book === "base") return p.lpOnly === false;
  if (book === "loop") return p.lpOnly !== false;
  return true;
}

export function planAction(input: PlanInput): Plan {
  if (!(input.action in CLOSE_FRACTION)) return { kind: "REFUSE", reason: `unknown keeper action ${input.action}` };

  // Next up 70 (the mirror case): a Base rung's business is the Base books only. The cross-chain loop's LP is USDC the
  // account borrowed on Solana, deployed on Base and owing its own ladder on the Solana side — spending it on a Base
  // repay (or closing it for a Base book) leaves the Solana rung nothing to sell or burn. Loop ids are skipped here;
  // the loop's own plan (`planBurn`) is the only one that names them.
  const baseBook = input.positions.filter((p) => bookAdmits(input.book, p));
  let selection: Selection;
  try {
    selection = selectIds(baseBook, input.action, input.usdcNeeded, input.idleUsdc);
  } catch (e) {
    return { kind: "REFUSE", reason: (e as Error).message };
  }

  if (selection.ids.length === 0 && input.idleUsdc === 0n) {
    const loopHeld = input.positions.length - baseBook.length;
    // Next up 70, review: an id the router could not place is NOT the loop's by proof. Leaving it silently out would hide a
    // stuck loop (its record dropped by a re-key, the BurnedToSolana going to the Solana ATA) behind "no LP value", so the
    // plan says which ids it could not place and why; the Solana side's own route is the one to read.
    const unplaced = input.positions.filter((p) => p.lpOnly === undefined);
    if (unplaced.length > 0) {
      return {
        kind: "NOTHING",
        reason: `no Base position to close (${unplaced.length} LP id(s) with no book record — an engine re-key drops it — held back: if they are the cross-chain loop's, the loop needs a Base debt-free crossing; the Solana side's route must be read)${loopHeld > unplaced.length ? `, and ${loopHeld - unplaced.length} cross-chain loop id(s) held back` : ""}`,
      };
    }
    return {
      kind: "NOTHING",
      reason: `no LP value to close and no idle USDC to repay${loopHeld > 0 ? ` (${loopHeld} cross-chain loop id(s) held back: not a Base book)` : ""} — only the owner can add collateral or repay`,
    };
  }
  // RT-20261203-4: a repay-only plan on dust spends a keeper transaction to repay an amount that cannot move any debt
  // (the same 100-unit floor `isLoanDust` uses). Anyone can send 1 wei of USDC to an account parked under its last
  // resort, and the repay-only unwind of it "confirms", so the donation used to buy a keeper send and a critical alert
  // per retry window. Dust is not a plan: say why and spend nothing.
  if (selection.ids.length === 0 && input.idleUsdc <= LOAN_DUST_UNITS) {
    return {
      kind: "NOTHING",
      reason: `no LP value to close and only ${input.idleUsdc} idle USDC base units — dust (the ${LOAN_DUST_UNITS}-unit loan-dust floor): a repay of it cannot become a protection, so no keeper transaction is spent on it`,
    };
  }

  // Group the selected ids by pool, most valuable pool first: the router
  // derives each batch's pool from the first id the account owns, so ids from
  // two pools cannot ride in one call. Each pool is one `unwind` — the same
  // selector, the same single grant.
  const byPool = new Map<Hex, bigint[]>();
  const poolValue = new Map<Hex, bigint>();
  for (const p of selection.ids) {
    const arr = byPool.get(p.poolId) ?? [];
    arr.push(p.id);
    byPool.set(p.poolId, arr);
    poolValue.set(p.poolId, (poolValue.get(p.poolId) ?? 0n) + (p.valueUsdc ?? 0n));
  }
  const pools = [...byPool.keys()].sort((a, b) => {
    const av = poolValue.get(a) ?? 0n;
    const bv = poolValue.get(b) ?? 0n;
    return bv > av ? 1 : bv < av ? -1 : 0;
  });

  const deadline = input.nowS + BigInt(input.txDeadlineS);
  const calls: KeeperCall[] = [];
  const closeIds: bigint[] = [];

  const unwindCall = (
    positionIds: bigint[],
    band: { minSqrtPriceX96: bigint; maxSqrtPriceX96: bigint },
    swap: SwapQuote,
    repayAmount: bigint
  ): KeeperCall => ({
    target: input.router,
    value: 0n,
    callback: false, // the account reads Permission.allowCallback, not this flag
    data: encodeFunctionData({
      abi: strategyRouterAbi,
      functionName: "unwind",
      args: [
        {
          collateralAsset: input.collateralAsset,
          positionIds,
          band,
          swap,
          repayAmount,
          withdrawAmount: 0n, // the keeper never moves collateral
          deadline,
        },
      ],
    }),
  });

  for (let i = 0; i < pools.length; i++) {
    const poolId = pools[i];
    const info = input.pools.get(poolId);
    if (info === undefined || info.sqrtPriceX96 <= 0n) {
      return { kind: "REFUSE", reason: `pool ${poolId} sqrtPrice unreadable or zero — refusing to close without a price band` };
    }
    const gate = poolBand(poolId, info, input.bandToleranceBps);
    if ("refuse" in gate) return gate.refuse;
    const band = gate.band;
    const ids = byPool.get(poolId)!;
    closeIds.push(...ids);
    // Only the LAST call repays: the earlier closes credit the account first,
    // so one repay sweeps everything they produced plus the idle balance.
    const isLast = i === pools.length - 1 && input.repay !== false;
    calls.push(unwindCall(ids, band, info.needsSwap ? info.swap : NO_SWAP, isLast ? MAX_UINT256 : 0n));
  }

  if (calls.length === 0) {
    if (input.repay === false) return { kind: "NOTHING", reason: "nothing to close and this plan does not repay" };
    // Repay-only: idle USDC is enough (or nothing could be closed). No ids, so
    // the router never reaches the swap and the band is unused.
    calls.push(unwindCall([], { minSqrtPriceX96: 1n, maxSqrtPriceX96: 2n }, NO_SWAP, MAX_UINT256));
  }

  const selector = calls[0].data.slice(0, 10) as Hex;
  return {
    kind: "CALLS",
    calls,
    closeIds,
    // One selector, one target: exactly the Permission the user signed.
    grantsNeeded: [{ target: input.router, selector }],
    expectedProceedsUsdc: selection.expectedProceedsUsdc,
    sizing: selection.sizing,
    leftOver: selection.leftOver,
  };
}
