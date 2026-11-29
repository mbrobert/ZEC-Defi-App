/**
 * The Base cbZEC lane (MASTER-PLAN Next up 1): a ZEC holder deposits cbZEC into their own Oilskin account and borrows
 * USDC on the Morpho Blue cbZEC/USDC market (D18), through Oilskin's GuardedMorphoBlueVenue and its Chainlink entry
 * guard (D20, D21).
 *
 * Nothing about that market is trusted until the venue the registry names is checked against this build's pins
 * (`NEXT_PUBLIC_OILSKIN_CBZEC_VENUE` / `_CBZEC_GUARD`) and against the market pinned in `packages/shared`
 * (`MORPHO_BLUE.cbZecMarket`, VERIFIED-BASE-FACTS Addendum 30). Only then are its numbers read, and the entry check
 * is asked of THAT venue. Every failure shuts the lane with a sentence; none leaves a partial lane.
 *
 * Two kinds of "shut" (founder, 2026-11-27):
 *  - the lane only: `venueOf(cbZEC)` is not the pinned venue (it may move behind the registry's timelock), the guard
 *    or the market differs, a venue change is pending, or a read failed;
 *  - `suspect`: the pinned venue answers with another Morpho, registry or loan token — immutable views, so the read
 *    RPC is not answering for the deploy at all, and every write should be refused, as RT-20261124-8's pins do.
 */
import { encodeAbiParameters, isAddressEqual, keccak256, type Address, type Hex } from "viem";
import { AERO_DEX, BASE_TOKENS, CHAINLINK_ZEC_USD, MORPHO_BLUE } from "@zyo/shared";
import { CHAINLINK_AGGREGATOR_ABI, CHAINLINK_ORACLE_ADAPTER_ABI, COLLATERAL_REGISTRY_ABI, GUARDED_VENUE_ABI, MORPHO_BLUE_ABI } from "./abi/oilskin";
import type { B20ProbeVerdict } from "@zyo/shared";
import { checkEntryOn, entryRefusal, type EntryCheck } from "./entryGuard";
import type { CbzecPins } from "./env";
import type { MarketRead, ReadClient } from "./reads";

/** The oldest ZEC/USD price the dashboard accepts: the guard's own bound, D21 (founder, 2026-11-23). */
export const CBZEC_PRICE_MAX_AGE_S = 90_000;

/** The guard's gap to Morpho's oracle, D21 (founder, 2026-11-23): the deploy's default, and the only value accepted. */
export const CBZEC_ORACLE_GAP_BPS = 50n;

/**
 * The guard's other decided numbers, D21 (founder, 2026-11-23; `Deploy.s.sol` takes them as its defaults and only
 * range-checks them): the peg bound, the pool average's window and the wait after a sequencer restart. RT-20261128-8:
 * a guard deployed with other values does not refuse what the copy says it refuses, so it closes the lane.
 */
export const CBZEC_GUARD_PEG_BPS = 300n;
export const CBZEC_GUARD_TWAP_WINDOW_S = 1_800;
export const CBZEC_GUARD_GRACE_S = 3_600n;
/** Chainlink's L2 sequencer uptime feed on Base (VERIFIED-BASE-FACTS Addendum 22, read 2026-11-22), the guard's `SEQUENCER_FEED`. */
export const CHAINLINK_BASE_SEQUENCER_UPTIME = "0xBCF85224fc0756B9Fa45aA7892530B47e10b6433" as Address;

const ZERO = "0x0000000000000000000000000000000000000000" as Address;
const CBZEC = BASE_TOKENS.cbZEC.address as Address;

export type CbZecLane =
  | {
      status: "open";
      venue: Address;
      guard: Address;
      marketId: Hex;
      /** The market's LLTV (liquidation loan-to-value), WAD, from the pinned params. */
      lltvWad: bigint;
      /** The market oracle's price, as the venue reads it: USDC base units per cbZEC base unit × 1e36. */
      oraclePrice1e36: bigint;
      /** USDC base units free to borrow on the market (supply − borrow). */
      liquidityAtomic: bigint;
      totalBorrowAssets: bigint;
      totalBorrowShares: bigint;
      /** The account's position on the market (zero for an account with none, or none yet). */
      borrowShares: bigint;
      collateralAtomic: bigint;
      /** `borrowRateRay(cbZEC)` — never `(USDC)`. */
      borrowRateRay: bigint;
      /** The venue's health factor for the account, WAD: the worst of every market the venue holds. */
      healthFactorWad: bigint;
      /** The guard's oldest acceptable price, seconds (D21: 90,000). */
      guardMaxAgeS: number;
      /** The entry check, asked of this same venue. */
      entry: EntryCheck;
    }
  | { status: "shut"; reason: string; suspect: boolean };

const shut = (reason: string, suspect = false): CbZecLane => ({ status: "shut", reason, suspect });
const same = (a: unknown, b: string) => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a) && isAddressEqual(a as Address, b as Address);
const field = <T>(v: unknown, name: string, i: number): T => (Array.isArray(v) ? v[i] : (v as Record<string, unknown>)?.[name]) as T;

type Read = (address: Address, abi: readonly unknown[], functionName: string, args?: readonly unknown[]) => Promise<unknown>;

/** Steps 2-3 of the lane read: the pinned venue's immutable wiring, and the pinned market behind it. */
async function checkPinnedMarket(read: Read, venue: Address, registry: Address): Promise<{ marketId: Hex } | { shut: CbZecLane }> {
  // 2. The venue's immutable wiring: another Morpho, registry or loan token means the answers are not the deploy's.
  const [morpho, venueRegistry, loanToken] = await Promise.all([read(venue, GUARDED_VENUE_ABI, "MORPHO"), read(venue, GUARDED_VENUE_ABI, "REGISTRY"), read(venue, GUARDED_VENUE_ABI, "LOAN_TOKEN")]);
  if (!same(morpho, MORPHO_BLUE.address) || !same(venueRegistry, registry) || !same(loanToken, BASE_TOKENS.USDC.address)) {
    return { shut: shut("The chain's answers about Oilskin's cbZEC lending venue do not match the deployment this site has on record. Nothing can be signed until they do.", true) };
  }

  // 3. The market behind cbZEC: the pinned id, and params that hash to it.
  const marketId = await read(venue, GUARDED_VENUE_ABI, "marketIdOf", [CBZEC]);
  if (typeof marketId !== "string" || marketId.toLowerCase() !== MORPHO_BLUE.marketIds.cbZEC_USDC.toLowerCase()) {
    return { shut: shut("Oilskin's cbZEC venue does not lend on the Morpho market this site has on record, so the cbZEC lane is closed.") };
  }
  const params = await read(venue, GUARDED_VENUE_ABI, "marketParamsOf", [CBZEC]);
  const p = { loanToken: field<string>(params, "loanToken", 0), collateralToken: field<string>(params, "collateralToken", 1), oracle: field<string>(params, "oracle", 2), irm: field<string>(params, "irm", 3), lltv: field<bigint>(params, "lltv", 4) };
  const m = MORPHO_BLUE.cbZecMarket;
  const paramsMatch = same(p.loanToken, m.loanToken) && same(p.collateralToken, m.collateralToken) && same(p.oracle, m.oracle) && same(p.irm, m.irm) && p.lltv === m.lltv;
  const idOf = paramsMatch
    ? keccak256(encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "address" }, { type: "address" }, { type: "uint256" }], [p.loanToken as Address, p.collateralToken as Address, p.oracle as Address, p.irm as Address, p.lltv]))
    : null;
  if (!paramsMatch || idOf?.toLowerCase() !== MORPHO_BLUE.marketIds.cbZEC_USDC.toLowerCase()) {
    return { shut: shut("The Morpho market behind Oilskin's cbZEC venue is not the one this site has on record (its oracle, interest model or liquidation level differs), so the cbZEC lane is closed.") };
  }
  return { marketId: marketId as Hex };
}

/**
 * The cbZEC market oracle's price for an EXISTING loan's keeper grant (RT-20261128-9): the pinned venue's wiring and
 * the pinned market are checked exactly as for an open, but not the registry's current or pending venue — those gate
 * new loans only, and a grant for a loan already open must stay renewable while a venue change waits or after one.
 * USDC base units per cbZEC base unit × 1e36, or an Error saying why not.
 */
export async function readCbZecPinnedOraclePrice(client: ReadClient, opts: { registry: Address; pins: CbzecPins }): Promise<bigint | Error> {
  const { pins, registry } = opts;
  if (pins.status !== "pinned") return new Error("this site has no record of Oilskin's cbZEC lending venue");
  const read: Read = (address, abi, functionName, args) => client.readContract({ address, abi, functionName, ...(args ? { args } : {}) } as never) as Promise<unknown>;
  try {
    const pinned = await checkPinnedMarket(read, pins.venue, registry);
    if ("shut" in pinned) return new Error(pinned.shut.status === "shut" ? pinned.shut.reason : "the cbZEC market does not match");
    const price = await read(pins.venue, GUARDED_VENUE_ABI, "oraclePrice", [CBZEC]);
    if (typeof price !== "bigint" || price <= 0n) return new Error("the cbZEC market's oracle price could not be read");
    return price;
  } catch {
    return new Error("Oilskin's cbZEC venue could not be read");
  }
}

/** Read the cbZEC lane for `account` (null before the account exists): pins first, then numbers, then the entry check. */
export async function readCbZecLane(client: ReadClient, opts: { registry: Address; pins: CbzecPins; account: Address | null }): Promise<CbZecLane> {
  const { pins, registry, account } = opts;
  if (pins.status === "none") return shut("This site is not set up for cbZEC on Base, so a cbZEC loan cannot be opened here.");
  if (pins.status === "unset") return shut("This site has no record of Oilskin's cbZEC lending venue, so a cbZEC loan cannot be opened here.");
  if (pins.status === "malformed") return shut(`This site's cbZEC settings are not valid, so a cbZEC loan cannot be opened here. ${pins.why}`);

  const read = (address: Address, abi: readonly unknown[], functionName: string, args?: readonly unknown[]) =>
    client.readContract({ address, abi, functionName, ...(args ? { args } : {}) } as never) as Promise<unknown>;

  try {
    // 1. The registry: which venue holds cbZEC, once, and no change waiting behind the timelock.
    const venue = await read(registry, COLLATERAL_REGISTRY_ABI, "venueOf", [CBZEC]);
    if (!same(venue, pins.venue)) {
      return shut(`The registry names ${String(venue)} as cbZEC's lending venue, which is not the venue this site has on record (${pins.venue}). The cbZEC lane is closed until the two agree.`);
    }
    const pending = await read(registry, COLLATERAL_REGISTRY_ABI, "pendingVenue", [CBZEC]);
    const pendingVenue = field<string>(pending, "venue", 0);
    if (typeof pendingVenue !== "string" || !same(pendingVenue, ZERO)) {
      return shut("A change of lending venue is waiting in the registry for cbZEC, so a new cbZEC loan is not opened until it settles.");
    }

    // 2-3. The venue's wiring and the market behind it (shared with the re-grant price, RT-20261128-9).
    const pinned = await checkPinnedMarket(read, pins.venue, registry);
    if ("shut" in pinned) return pinned.shut;
    const marketId = pinned.marketId;

    // 4. The guard: the pinned one, on the pinned feed and pool, at D21's gap.
    const [guard, gap] = await Promise.all([read(pins.venue, GUARDED_VENUE_ABI, "entryGuardOf", [CBZEC]), read(pins.venue, GUARDED_VENUE_ABI, "MAX_ORACLE_GAP_BPS")]);
    if (!same(guard, pins.guard)) return shut("Oilskin's cbZEC venue does not use the price check this site has on record, so the cbZEC lane is closed.");
    if (gap !== CBZEC_ORACLE_GAP_BPS) return shut("Oilskin's cbZEC venue is set to a different price tolerance than the one decided for it (0.5 %), so the cbZEC lane is closed.");
    const [feed, pool, maxAge] = await Promise.all([read(pins.guard, CHAINLINK_ORACLE_ADAPTER_ABI, "FEED"), read(pins.guard, CHAINLINK_ORACLE_ADAPTER_ABI, "POOL"), read(pins.guard, CHAINLINK_ORACLE_ADAPTER_ABI, "maxAge")]);
    if (!same(feed, CHAINLINK_ZEC_USD) || !same(pool, AERO_DEX.pools.USDC_cbZEC.address)) {
      return shut("The cbZEC price check reads a different price feed or pool than the ones this site has on record, so the cbZEC lane is closed.");
    }
    if (maxAge !== BigInt(CBZEC_PRICE_MAX_AGE_S)) {
      return shut("The cbZEC price check accepts a different price age than the one decided for it (25 hours), so the cbZEC lane is closed.");
    }
    // RT-20261128-8: the rest of D21 — a guard with another peg bound, average window, restart wait or sequencer feed
    // does not refuse what this site says it refuses.
    const [pegBps, twapWindow, grace, sequencer] = await Promise.all([read(pins.guard, CHAINLINK_ORACLE_ADAPTER_ABI, "maxDeviationBps"), read(pins.guard, CHAINLINK_ORACLE_ADAPTER_ABI, "twapWindow"), read(pins.guard, CHAINLINK_ORACLE_ADAPTER_ABI, "gracePeriod"), read(pins.guard, CHAINLINK_ORACLE_ADAPTER_ABI, "SEQUENCER_FEED")]);
    if (pegBps !== CBZEC_GUARD_PEG_BPS || Number(twapWindow) !== CBZEC_GUARD_TWAP_WINDOW_S || typeof twapWindow !== "number" || grace !== CBZEC_GUARD_GRACE_S || !same(sequencer, CHAINLINK_BASE_SEQUENCER_UPTIME)) {
      return shut("The cbZEC price check is set differently from the one decided for it (its peg bound, price average, restart wait or sequencer feed), so the cbZEC lane is closed.");
    }

    // 5. The numbers, now that every address is the pinned one.
    const [price, rate, market] = await Promise.all([read(pins.venue, GUARDED_VENUE_ABI, "oraclePrice", [CBZEC]), read(pins.venue, GUARDED_VENUE_ABI, "borrowRateRay", [CBZEC]), read(MORPHO_BLUE.address as Address, MORPHO_BLUE_ABI, "market", [marketId])]);
    const totalSupplyAssets = field<bigint>(market, "totalSupplyAssets", 0);
    const totalBorrowAssets = field<bigint>(market, "totalBorrowAssets", 2);
    const totalBorrowShares = field<bigint>(market, "totalBorrowShares", 3);
    if (typeof price !== "bigint" || price <= 0n || typeof rate !== "bigint" || typeof totalSupplyAssets !== "bigint" || typeof totalBorrowAssets !== "bigint" || typeof totalBorrowShares !== "bigint") {
      return shut("The cbZEC market's price or totals could not be read, so a cbZEC loan cannot be sized now. Try again in a moment.");
    }
    let borrowShares = 0n;
    let collateralAtomic = 0n;
    let healthFactorWad = 2n ** 256n - 1n;
    if (account) {
      const [position, hf] = await Promise.all([read(MORPHO_BLUE.address as Address, MORPHO_BLUE_ABI, "position", [marketId, account]), read(pins.venue, GUARDED_VENUE_ABI, "healthFactor", [account])]);
      borrowShares = field<bigint>(position, "borrowShares", 1);
      collateralAtomic = field<bigint>(position, "collateral", 2);
      if (typeof borrowShares !== "bigint" || typeof collateralAtomic !== "bigint" || typeof hf !== "bigint") {
        return shut("Your account's cbZEC position could not be read, so a cbZEC loan cannot be sized now. Try again in a moment.");
      }
      healthFactorWad = hf;
    }

    // 6. The entry check, asked of this same venue.
    const entry = await checkEntryOn(client, pins.venue, pins.guard, CBZEC, "cbZEC");
    return {
      status: "open",
      venue: pins.venue,
      guard: pins.guard,
      marketId: marketId as Hex,
      lltvWad: MORPHO_BLUE.cbZecMarket.lltv,
      oraclePrice1e36: price,
      liquidityAtomic: totalSupplyAssets > totalBorrowAssets ? totalSupplyAssets - totalBorrowAssets : 0n,
      totalBorrowAssets,
      totalBorrowShares,
      borrowShares,
      collateralAtomic,
      borrowRateRay: rate,
      healthFactorWad,
      guardMaxAgeS: CBZEC_PRICE_MAX_AGE_S,
      entry,
    };
  } catch {
    return shut("Oilskin's cbZEC venue could not be read, so a cbZEC loan cannot be opened now. Try again in a moment.");
  }
}

/**
 * Chainlink ZEC/USD (the pinned proxy), for the dashboard's cbZEC price (founder answer a, 2026-11-27). Decimals are
 * read, never assumed (this feed reports 18). Refused: a non-positive answer, a future timestamp, or one older than
 * `maxAgeS` (the guard's own `maxAge`, D21). It prices ZEC, not cbZEC; the guard's pool cross-check covers that.
 */
export async function readZecUsd(client: ReadClient, opts: { maxAgeS: number; nowS: number }): Promise<{ ok: true; priceUsd: number; updatedAt: number } | { ok: false; reason: string }> {
  try {
    const [round, decimals] = await Promise.all([
      client.readContract({ address: CHAINLINK_ZEC_USD as Address, abi: CHAINLINK_AGGREGATOR_ABI, functionName: "latestRoundData" } as never) as Promise<unknown>,
      client.readContract({ address: CHAINLINK_ZEC_USD as Address, abi: CHAINLINK_AGGREGATOR_ABI, functionName: "decimals" } as never) as Promise<unknown>,
    ]);
    const answer = field<bigint>(round, "answer", 1);
    const updatedAt = field<bigint>(round, "updatedAt", 3);
    const d = Number(decimals);
    if (typeof answer !== "bigint" || typeof updatedAt !== "bigint" || !Number.isInteger(d) || d < 0 || d > 36) return { ok: false, reason: "ZEC's price could not be read." };
    if (answer <= 0n) return { ok: false, reason: "ZEC's price feed reports no usable price." };
    const at = Number(updatedAt);
    if (at > opts.nowS) return { ok: false, reason: "ZEC's price feed reports a time in the future." };
    if (opts.nowS - at > opts.maxAgeS) return { ok: false, reason: `ZEC's price is ${Math.round((opts.nowS - at) / 60)} minutes old, older than the check allows.` };
    return { ok: true, priceUsd: Number(answer) / 10 ** d, updatedAt: at };
  } catch {
    return { ok: false, reason: "ZEC's price could not be read." };
  }
}

// ---------------------------------------------------------------------------
// Sizing (founder answer b, 2026-11-27)
// ---------------------------------------------------------------------------

/**
 * The margin under the floor's limit, bps: the borrow is at most 98.7 % of what the floor allows. 1.3 % since the
 * founder's answer of 2026-11-28 (Next up 89): 99 % of single ZEC/USD feed moves on Base are smaller (one-step p99
 * 1.264 %, VERIFIED-BASE-FACTS Addendum 32), so a floor borrow rarely fails between the last check and the block.
 * It was 0.5 % (answer b of 2026-11-27), exactly one 0.5 % feed step.
 */
export const CBZEC_SIZING_MARGIN_BPS = 130n;

const WAD = 10n ** 18n;
const ORACLE_PRICE_SCALE = 10n ** 36n;
// Morpho Blue SharesMathLib.
const VIRTUAL_SHARES = 10n ** 6n;
const VIRTUAL_ASSETS = 1n;
const mulDivUp = (x: bigint, y: bigint, d: bigint) => (x * y + (d - 1n)) / d;
const toSharesUp = (assets: bigint, ta: bigint, ts: bigint) => mulDivUp(assets, ts + VIRTUAL_SHARES, ta + VIRTUAL_ASSETS);
const toAssetsUp = (shares: bigint, ta: bigint, ts: bigint) => mulDivUp(shares, ta + VIRTUAL_ASSETS, ts + VIRTUAL_SHARES);
/** `held × price ÷ 1e36 × lltv`, rounded down twice, as `MorphoBlueVenue._tryMaxBorrow`. */
const maxBorrowOf = (held: bigint, price1e36: bigint, lltvWad: bigint) => (((held * price1e36) / ORACLE_PRICE_SCALE) * lltvWad) / WAD;
const usdc2 = (a: bigint) => (Number(a) / 1e6).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const hf2 = (w: bigint) => (Number(w) / 1e18).toFixed(2);

export interface CbZecSizingInput {
  /** The new deposit, cbZEC base units. */
  depositAtomic: bigint;
  /** The entry health factor chosen on the slider, WAD; at or above the floor. */
  targetHfWad: bigint;
  /** The registry's entry floor, WAD (`entryHfFloorWad`). */
  floorWad: bigint;
  oraclePrice1e36: bigint;
  lltvWad: bigint;
  totalBorrowAssets: bigint;
  totalBorrowShares: bigint;
  liquidityAtomic: bigint;
  /** The account's position on the market before the open. */
  borrowShares: bigint;
  collateralAtomic: bigint;
  /** The venue's health factor for the account before the open, WAD: the worst of every market it holds. */
  healthFactorWad: bigint;
}

/**
 * The USDC to borrow, in base units, for a cbZEC open — with the arithmetic `MorphoBlueVenue._borrowIn` checks
 * (MorphoBlueVenue.sol `_tryMaxBorrow`, `_marketDebt`, `_marketHealth`), never floats:
 *  - this deposit at the chosen HF: `maxBorrow(deposit) ÷ HF`;
 *  - capped so the WHOLE market position (what the account held + the deposit; its debt + this borrow) stays at
 *    most 98.7 % of the floor's limit (CBZEC_SIZING_MARGIN_BPS) — less the debt already owed (`toAssetsUp`, as the venue counts it)
 *    and two base units for Morpho's round-ups (one share up on the borrow, one asset up on the debt);
 *  - then the venue's own check is run on the result: a borrow it would refuse is refused here.
 * The venue checks the worst health factor of every market it holds, so an account already under the floor is
 * refused before anything is sized. The market totals are read without the interest accrued since its last update
 * (the venue accrues them): the debt already owed is undercounted by that interest, so `hfAfterWad` can read a
 * little high on a top-up. What keeps the borrow over the floor is the venue's own accrued `healthFactor`, checked
 * above, and the 1.3 % — not an exact count of that interest.
 */
export function cbZecBorrowAtomic(i: CbZecSizingInput): { ok: true; borrowAtomic: bigint; hfAfterWad: bigint } | { ok: false; reason: string } {
  if (i.depositAtomic <= 0n) return { ok: false, reason: "Enter a cbZEC amount to deposit." };
  if (i.floorWad <= 0n || i.targetHfWad < i.floorWad) return { ok: false, reason: `A health factor under the registry's floor of ${hf2(i.floorWad)} cannot be opened.` };
  if (i.healthFactorWad < i.floorWad) {
    return { ok: false, reason: `Your account's health factor is ${hf2(i.healthFactorWad)} today, under the registry's floor of ${hf2(i.floorWad)}, so the lending venue would refuse any new borrow. Repay some of the loan first.` };
  }
  const held = i.collateralAtomic + i.depositAtomic;
  const maxBorrow = maxBorrowOf(held, i.oraclePrice1e36, i.lltvWad);
  const priorOwed = i.borrowShares === 0n ? 0n : toAssetsUp(i.borrowShares, i.totalBorrowAssets, i.totalBorrowShares);
  const atFloor = (maxBorrow * WAD) / i.floorWad;
  const room = (atFloor * (10_000n - CBZEC_SIZING_MARGIN_BPS)) / 10_000n - priorOwed - 2n;
  const forDeposit = (maxBorrowOf(i.depositAtomic, i.oraclePrice1e36, i.lltvWad) * WAD) / i.targetHfWad;
  const tooSmall = { ok: false as const, reason: "This deposit is too small to borrow any USDC against." };
  if (forDeposit <= 0n) return tooSmall;
  if (room <= 0n) {
    if (priorOwed === 0n) return tooSmall;
    return { ok: false, reason: "This account already borrows as much as its cbZEC allows at the registry's floor, so this deposit leaves no room for a new borrow." };
  }
  const borrow = forDeposit < room ? forDeposit : room;
  if (borrow > i.liquidityAtomic) {
    return { ok: false, reason: `The Morpho cbZEC/USDC market cannot fund this borrow right now: it has ${usdc2(i.liquidityAtomic)} USDC free to lend and this position would borrow ${usdc2(borrow)}.` };
  }
  // The venue's check, on the numbers it will see.
  const minted = toSharesUp(borrow, i.totalBorrowAssets, i.totalBorrowShares);
  const owed = toAssetsUp(i.borrowShares + minted, i.totalBorrowAssets + borrow, i.totalBorrowShares + minted);
  const hfAfterWad = (maxBorrow * WAD) / owed;
  if (hfAfterWad < i.floorWad) return { ok: false, reason: "This borrow would leave the position under the registry's floor, so it is not offered." };
  return { ok: true, borrowAtomic: borrow, hfAfterWad };
}

// ---------------------------------------------------------------------------
// The wizard's view of the lane
// ---------------------------------------------------------------------------

/** USD per cbZEC from the market oracle's 1e36 price (USDC 6 decimals, cbZEC 8): display and the float preview only. */
export function cbZecOracleUsd(price1e36: bigint): number {
  return Number(price1e36) / 1e34;
}

/**
 * The market the wizard prices a cbZEC open on: Morpho's cbZEC/USDC market, never Aave's. cbZEC gets a reserve row
 * built from the open lane (LLTV as both the liquidation threshold and the maximum LTV, as Morpho has one number;
 * the oracle's price; no supply interest — Morpho pays none on collateral), and the USDC rate and free liquidity
 * become the cbZEC market's. Any other collateral gets `market` unchanged; a lane that is not open leaves cbZEC
 * with no row, so the wizard offers it nothing.
 */
export function marketForCollateral(market: MarketRead, collateral: string, lane: CbZecLane | null): MarketRead {
  if (collateral !== "cbZEC") return market;
  if (!lane || lane.status !== "open") return { ...market, reserves: { ...market.reserves, cbZEC: null } };
  const lltvBps = Number(lane.lltvWad / 10n ** 14n);
  const usdc = market.reserves.USDC;
  return {
    ...market,
    reserves: {
      ...market.reserves,
      cbZEC: {
        symbol: "cbZEC",
        liquidationThresholdBps: lltvBps,
        ltvBps: lltvBps,
        liquidationBonusBps: 0,
        usageAsCollateralEnabled: true,
        borrowingEnabled: false,
        isActive: true,
        isFrozen: false,
        variableBorrowAprPct: 0,
        supplyAprPct: 0,
        priceUsd: cbZecOracleUsd(lane.oraclePrice1e36),
      },
      USDC: usdc ? { ...usdc, availableUnits: Number(lane.liquidityAtomic) / 1e6 } : usdc,
    },
    usdcBorrowAprPct: (Number(lane.borrowRateRay) / 1e27) * 100,
  };
}

const ONE_WAD = 10n ** 18n;

/**
 * Why a cbZEC open cannot go ahead, in plain sentences (empty = it may). The same list on the Review step and again
 * in `runOpen` before any wallet prompt:
 *  - the lane must be open (pinned venue, guard and market; nothing pending);
 *  - the registry is the one switch (founder, 2026-11-24): `isEnabled(cbZEC)` must read true;
 *  - the entry guard must pass, and a venue with no guard is refused for cbZEC (D20);
 *  - hold or spot only in stage 1 — no pool deposit with cbZEC as collateral;
 *  - the B20 check (answers d and g): every probe must have run and be clear, with a multiplier of exactly 1e18.
 */
export function cbZecOpenProblems(i: { lane: CbZecLane | null; registryEnabled: boolean | undefined; b20: readonly B20ProbeVerdict[] | null; strategy: "lp" | "hold" | "spot" | null }): string[] {
  const out: string[] = [];
  if (!i.lane) out.push("Oilskin's cbZEC lending venue is still being read. Wait a moment.");
  else if (i.lane.status === "shut") out.push(i.lane.reason);
  if (i.registryEnabled !== true) out.push("cbZEC is not switched on in Oilskin's collateral registry yet, so a cbZEC loan cannot be opened.");
  if (i.lane?.status === "open") {
    const refusal = entryRefusal(i.lane.entry, { requireGuard: true });
    if (refusal) out.push(refusal);
  }
  if (i.strategy === "lp") out.push("A cbZEC loan opens to hold the USDC or to buy with it. Putting it into a pool is not offered for cbZEC yet.");
  if (!i.b20 || i.b20.length === 0) {
    out.push("cbZEC's transfer check has not run yet, so the loan is not opened. Wait a moment.");
  } else {
    for (const v of i.b20) {
      if (v.status === "blocked") out.push(`cbZEC's transfer check refused: ${v.sentence}`);
      else if (v.status !== "clear") out.push(`cbZEC's transfer check could not be completed, so the loan is not opened: ${v.sentence}`);
      else if (v.multiplierWad !== ONE_WAD) out.push("cbZEC reports a balance multiplier other than 1, so balances could change on their own. The loan is not opened.");
    }
  }
  return out;
}

/**
 * Next up 1b: the cbZEC checks for an EXIT. The open refuses on any of them (`readCbZecLane`); a close never does
 * (founder, 2026-11-28: "warn, never refuse") — the router resolves the venue from the registry itself, and refusing
 * would trap the owner's coin behind a website check. So this returns sentences to show above the Close button and
 * nothing else: no price, no entry check, no refusal on a tripped guard or a pending venue change. It never throws.
 */
export async function readCbZecExit(client: ReadClient, opts: { registry: Address; pins: CbzecPins }): Promise<{ warnings: string[] }> {
  const { pins, registry } = opts;
  const warnings: string[] = [];
  if (pins.status !== "pinned") {
    warnings.push("This site has no valid record of Oilskin's cbZEC lending venue, so it cannot check it; the close goes to the venue the registry names.");
    return { warnings };
  }
  const read = (address: Address, abi: readonly unknown[], functionName: string, args?: readonly unknown[]) =>
    client.readContract({ address, abi, functionName, ...(args ? { args } : {}) } as never) as Promise<unknown>;
  try {
    const venue = await read(registry, COLLATERAL_REGISTRY_ABI, "venueOf", [CBZEC]);
    if (!same(venue, pins.venue)) {
      warnings.push(`The registry names ${String(venue)} as cbZEC's lending venue, not the one this site has on record (${pins.venue}). Your close goes to the venue the registry names; check it before you sign.`);
    }
    const [morpho, venueRegistry, loanToken] = await Promise.all([read(pins.venue, GUARDED_VENUE_ABI, "MORPHO"), read(pins.venue, GUARDED_VENUE_ABI, "REGISTRY"), read(pins.venue, GUARDED_VENUE_ABI, "LOAN_TOKEN")]);
    if (!same(morpho, MORPHO_BLUE.address) || !same(venueRegistry, registry) || !same(loanToken, BASE_TOKENS.USDC.address)) {
      warnings.push("The chain's answers about Oilskin's cbZEC lending venue do not match the deployment this site has on record. Check what your wallet shows before you sign.");
    }
  } catch {
    warnings.push("Oilskin's cbZEC venue could not be checked just now. The close still goes to the venue the registry names.");
  }
  return { warnings };
}
