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
import { checkEntryOn, type EntryCheck } from "./entryGuard";
import type { CbzecPins } from "./env";
import type { ReadClient } from "./reads";

/** The oldest ZEC/USD price the dashboard accepts: the guard's own bound, D21 (founder, 2026-11-23). */
export const CBZEC_PRICE_MAX_AGE_S = 90_000;

/** The guard's gap to Morpho's oracle, D21 (founder, 2026-11-23): the deploy's default, and the only value accepted. */
export const CBZEC_ORACLE_GAP_BPS = 50n;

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

    // 2. The venue's immutable wiring: another Morpho, registry or loan token means the answers are not the deploy's.
    const [morpho, venueRegistry, loanToken] = await Promise.all([read(pins.venue, GUARDED_VENUE_ABI, "MORPHO"), read(pins.venue, GUARDED_VENUE_ABI, "REGISTRY"), read(pins.venue, GUARDED_VENUE_ABI, "LOAN_TOKEN")]);
    if (!same(morpho, MORPHO_BLUE.address) || !same(venueRegistry, registry) || !same(loanToken, BASE_TOKENS.USDC.address)) {
      return shut("The chain's answers about Oilskin's cbZEC lending venue do not match the deployment this site has on record. Nothing can be signed until they do.", true);
    }

    // 3. The market behind cbZEC: the pinned id, and params that hash to it.
    const marketId = await read(pins.venue, GUARDED_VENUE_ABI, "marketIdOf", [CBZEC]);
    if (typeof marketId !== "string" || marketId.toLowerCase() !== MORPHO_BLUE.marketIds.cbZEC_USDC.toLowerCase()) {
      return shut("Oilskin's cbZEC venue does not lend on the Morpho market this site has on record, so the cbZEC lane is closed.");
    }
    const params = await read(pins.venue, GUARDED_VENUE_ABI, "marketParamsOf", [CBZEC]);
    const p = { loanToken: field<string>(params, "loanToken", 0), collateralToken: field<string>(params, "collateralToken", 1), oracle: field<string>(params, "oracle", 2), irm: field<string>(params, "irm", 3), lltv: field<bigint>(params, "lltv", 4) };
    const m = MORPHO_BLUE.cbZecMarket;
    const paramsMatch = same(p.loanToken, m.loanToken) && same(p.collateralToken, m.collateralToken) && same(p.oracle, m.oracle) && same(p.irm, m.irm) && p.lltv === m.lltv;
    const idOf = paramsMatch
      ? keccak256(encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "address" }, { type: "address" }, { type: "uint256" }], [p.loanToken as Address, p.collateralToken as Address, p.oracle as Address, p.irm as Address, p.lltv]))
      : null;
    if (!paramsMatch || idOf?.toLowerCase() !== MORPHO_BLUE.marketIds.cbZEC_USDC.toLowerCase()) {
      return shut("The Morpho market behind Oilskin's cbZEC venue is not the one this site has on record (its oracle, interest model or liquidation level differs), so the cbZEC lane is closed.");
    }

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
      lltvWad: m.lltv,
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
