import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeErrorResult,
  encodeEventTopics,
  encodeFunctionResult,
  getAddress,
  keccak256,
  parseTransaction,
  recoverTransactionAddress,
  type Hex,
} from "viem";
import { AAVE_V3, COLLATERAL_ASSETS, COLLATERAL_SYMBOLS, MORPHO_BLUE } from "@zyo/shared";
import { GRANT_SELECTORS, cctpMessengerAbi, cctpTransmitterAbi, aaveVenueAbi, clPoolAbi, collateralRegistryAbi, collateralVenueAbi, directLpVenueAbi, erc20BalanceAbi, lpVenueAbi, morphoBlueAbi, morphoVenueViewsAbi, oilskinAccountAbi, strategyRouterAbi, swapAdapterAbi } from "../src/abi/oilskin.js";
import { CCTP_DOMAINS, CCTP_V2_BASE, encodeCctpBurnMessageV2, evmAddressToBytes32 } from "@zyo/shared";
import { oilskinAccountFactoryAbi } from "../src/abi/oilskin.js";
import { FACTORY } from "./fixtures.js";
import type { Address } from "../src/types/evm.js";
import { MAX_UINT256 } from "../src/types/evm.js";
import type { MockChain, MockLog } from "./mockChain.js";
import { USDC } from "./fixtures.js";

/**
 * Behavioural mock of OilskinAccount + StrategyRouter + SnuggleLpVenue (+ the
 * swap adapter the router settles through) on top of MockChain.
 *
 * `eth_call` simulations validate without mutating; signed raw transactions
 * (eth_sendRawTransaction) are decoded, sender-recovered, executed against the
 * mock state (positions closed inside the router's nested path, the non-USDC
 * leg swapped under the quote's floor, Aave debt repaid) and given a receipt.
 * Reverts carry real ABI-encoded error data so viem decodes the error name
 * exactly as it would on Base.
 *
 * It models the CONTRACTS AS THEY ARE AFTER FIX ROUND 1:
 *   • `Call` is a 4-tuple ending in `callback`;
 *   • `grantOf` returns 7 values, the last being `allowCallback`;
 *   • `unwind` takes `positionIds` and closes them itself (the keeper no
 *     longer makes a root `closeMany` call — the whole point of D5);
 *   • the swap is bounded by a RATE (`quotedIn`/`quotedOut`/`maxSlippageBps`),
 *     and an unpriced quote reverts `ZeroQuote()`.
 */
export interface MockOilskinOptions {
  router: Address;
  lpVenue: Address;
  /**
   * The direct Slipstream venue (`router.LP_VENUE_DIRECT()`), 2026-09-11. Absent = the zero
   * address, the shape of a deployment without one. Its ids live in the same `positions` map
   * (the mock router closes any id) but are listed only by ITS `positionsOf`, and `ownedPool`
   * answers for them the way the real venue does for a gauge-staked id.
   */
  lpVenueDirect?: Address;
  usdc?: Address;
  /** `router.REGISTRY()`. Defaults to REGISTRY_ADDR. */
  registry?: Address;
  /** The AaveV3Venue every enabled asset resolves to by default. Defaults to AAVE_VENUE_ADDR. */
  aaveVenue?: Address;
}

export interface MockGrant {
  active: boolean;
  allowCallback: boolean;
  expiry: number;
}

/** What one id pays out when it closes, per pool token. */
export interface CloseYield {
  usdc: bigint;
  other: bigint;
}

/** The non-USDC leg of the default mock pool (8 decimals, like cbBTC/cbZEC). */
export const OTHER_TOKEN = getAddress("0x0000000000000000000000000000000000000e11") as Address;
export const POOL_ADDR = getAddress("0x00000000000000000000000000000000000000b0") as Address;
export const REGISTRY_ADDR = getAddress("0x0000000000000000000000000000000000000e12") as Address;
export const AAVE_VENUE_ADDR = getAddress("0x0000000000000000000000000000000000000e13") as Address;
/**
 * A venue that is NOT an AaveV3Venue — a MorphoBlueVenue stand-in: `PROVIDER()` reverts on it and
 * its ICollateralVenue views answer from the isolated-market state in `MockOilskin.morpho`
 * (worst-market health factor, per-market debt, LLTV read per asset), the shape
 * `contracts/src/venues/MorphoBlueVenue.sol` has.
 */
export const OTHER_VENUE_ADDR = getAddress("0x0000000000000000000000000000000000000e14") as Address;
export const MORPHO_VENUE_ADDR = OTHER_VENUE_ADDR;
/** An address with a contract that answers NOTHING the reader asks — a venue the keeper cannot talk to. */
export const DEAD_VENUE_ADDR = getAddress("0x0000000000000000000000000000000000000e16") as Address;
/** The direct Slipstream venue and the gauge that owns its staked NFTs (2026-09-11). */
export const LP_VENUE_DIRECT_ADDR = getAddress("0x0000000000000000000000000000000000000e17") as Address;
export const DIRECT_GAUGE_ADDR = getAddress("0x0000000000000000000000000000000000000e18") as Address;

/** One isolated-market position on the Morpho-style mock venue. */
export interface MockMorphoPosition {
  /** Collateral held in the market, raw units of the collateral token. */
  collateral: bigint;
  /** USDC owed in that market, raw units (6 decimals). */
  debt: bigint;
}

export class MockOilskin {
  readonly usdc: Address;
  /** `${keeper}:${target}:${selector}` (lowercase) → grant */
  grants = new Map<string, MockGrant>();
  positions = new Map<string, { id: bigint; poolId: Hex }[]>();
  positionsFault = new Map<string, { code: number; index: bigint }>();
  /** When set, a keeper unwind that closes positions reverts with the venue's KeeperTwapGuard error (RC-2). */
  twapGuard: { kind: "far"; pool: Address; spotTick: number; twapTick: number } | { kind: "unavailable"; pool: Address } | null = null;
  /** The router's keeper-path swap binding (RT-20261124-6): when set, a keeper unwind that closes ids reverts with it. */
  routerGuard: { name: "KeeperQuoteOffSpot" | "RouteNotLpPool" | "PoolWithoutUsdc" | "KeeperSlippageAboveCap" | "KeeperAccountHealthy"; args: readonly unknown[] } | null = null;
  /**
   * Next up 44/150: collateral assets (lowercase) whose exit list changed since the owner allowed them — a keeper unwind
   * naming one reverts KeeperAssetNotAllowed before anything else, as the router's hash check does.
   */
  keeperPaused = new Set<string>();
  /** Next up 150: the collateral every keeper unwind named, in order, with whether it was the sent transaction. */
  unwindNamed: { asset: Address; mutate: boolean }[] = [];
  /** Next up 150: collateral assets (lowercase) the owner never allowed or revoked — keeperAssetAllowed reads false. */
  keeperRevoked = new Set<string>();
  /** Next up 150: keeperAssetAllowed reverts (an unreadable flag). */
  keeperFlagUnreadable = false;
  /** Next up 10: when set, the router refuses a keeper burn because the account owes on Base (KeeperBurnWithBaseDebt). */
  burnBaseDebt: { venue: Address; owed: bigint } | null = null;
  /** Next up 70: ids `openLpOnly` minted, as `account:id` keys, and a switch that makes the record unreadable. */
  lpOnlyIds = new Set<string>();
  /** `account:id` → an id's book, stated exactly (`setBook`); absent, the per-account rule in `lpOnlyId` decides. */
  books = new Map<string, boolean>();
  lpOnlyUnreadable = false;
  poolPrices = new Map<Hex, bigint>();
  /** poolId → (token0, token1, pool). Defaults to (USDC, OTHER_TOKEN, POOL_ADDR). */
  poolTokens = new Map<Hex, { token0: Address; token1: Address; pool: Address }>();
  tokenDecimals = new Map<string, number>([[OTHER_TOKEN.toLowerCase(), 8]]);
  tickSpacing = new Map<string, number>([[POOL_ADDR.toLowerCase(), 200]]);
  usdcBalances = new Map<string, bigint>();
  /**
   * The cross-chain mirror (D6 / A5.1–A5.2): `router.solanaRecipient(account)` per account (bytes32), the
   * messenger and transmitter addresses the burn's three events come from, and a counter for the nonce.
   */
  solanaRecipients = new Map<string, `0x${string}`>();
  // Circle's real Base addresses (Next up 50: the keeper reads CCTP events only from these emitters).
  cctpMessenger = getAddress(CCTP_V2_BASE.tokenMessengerV2) as Address;
  cctpTransmitter = getAddress(CCTP_V2_BASE.messageTransmitterV2) as Address;
  /** Every installed account, so the mock factory can answer `accountOf(owner)` (Next up 50). */
  private readonly installedAccounts: Address[] = [];
  /** A deterministic owner per mock account (the account's address hex, reversed). */
  ownerOf(account: Address): Address {
    return getAddress("0x" + account.slice(2).toLowerCase().split("").reverse().join("")) as Address;
  }
  cctpNonce = 0n;
  /** Per-id payout when it closes. */
  closeYield = new Map<bigint, CloseYield>();
  defaultCloseYield: CloseYield = { usdc: 1_000_000_000n, other: 0n };
  /** Execution vs the quoted rate, in bps: 10000 = exactly the quote, 9000 = 10 % worse. */
  swapExecutionBps = 10_000n;
  executed: { account: Address; from: Address; calls: { target: Address; selector: Hex }[]; mutate: boolean }[] = [];
  txFrom: Address[] = [];
  /** Force the next executed tx to revert on-chain (receipt status 0). */
  failNextTx = false;
  /**
   * Audit wave 2, M-HIGH-1: the router resolved a venue that held nothing, found no debt, repaid
   * nothing and SUCCEEDED. This makes the mock's unwind do exactly that — closes go through, the
   * repay leg finds no debt — so the receipt is a success whose `LeveragedLpUnwound.repaid` is 0.
   */
  strandRepay = false;
  /**
   * The router as it stood on 2026-09-08 (RISKS §8 residual (a)): the repay went to the FIRST venue
   * in `[venueOf, ...previousVenues]` holding anything of the account's — debt OR collateral — so
   * dust or a small healthy debt on the registry's new pointer took it while the previous venue's
   * debt rode. The default models the router since 2026-09-09: every owing venue, worst first.
   */
  repayFirstHoldingVenueOnly = false;
  /** `LeveragedLpUnwound` / `VenueRepaid` logs emitted by the transaction being executed right now. */
  private pendingLogs: MockLog[] = [];
  /**
   * The registry as the venue reader reads it (audit wave 2, M-HIGH-2): which assets are enabled,
   * which venue each resolves to now and resolved to before, and what each venue answers.
   */
  enabledAssets = new Map<string, boolean>(COLLATERAL_SYMBOLS.map((s) => [COLLATERAL_ASSETS[s].address.toLowerCase(), COLLATERAL_ASSETS[s].enabled]));
  venueOf = new Map<string, Address>();
  /** `registry.previousVenues(asset)` — what `acceptVenue` appends on chain (audit wave 2, M-HIGH-1). */
  previousVenuesOf = new Map<string, Address[]>();
  venueProviders = new Map<string, Address | null>();
  /** `venue.enabled()` per venue; default true. */
  venueEnabled = new Map<string, boolean>();
  /** `${venue}:${functionName}` (lowercase) → the call reverts. */
  venueFaults = new Set<string>();
  /** `${venue}:${functionName}` (lowercase) → a fixed answer instead of the derived one (to make a venue lie). */
  venueOverrides = new Map<string, bigint>();
  /** `${functionName}:${asset}` (lowercase) → the registry call reverts. */
  registryFaults = new Set<string>();
  /**
   * Isolated-market venue state behind every NON-Aave mock venue (the Morpho stand-in). LLTV per
   * collateral defaults to the 86 % both verified Base markets carry (docs/VERIFIED-BASE-FACTS.md,
   * 2026-09-07); the market oracle price defaults to the chain's Aave price for the asset, so the
   * venue and the keeper's feed agree unless a test moves one of them.
   */
  morpho = {
    lltvBps: new Map<string, bigint>(
      COLLATERAL_SYMBOLS.filter((s) => COLLATERAL_ASSETS[s].enabled).map((s) => [COLLATERAL_ASSETS[s].address.toLowerCase(), 8600n])
    ),
    /** Market oracle price: USDC per one collateral unit, 8 decimals (the mock of Morpho's 1e36-scaled price). */
    price8: new Map<string, bigint>(),
    positions: new Map<string, Map<string, MockMorphoPosition>>(),
  };
  /**
   * Next up 118 — the Morpho Blue contract behind the Morpho-style venue. `venue.MORPHO()` answers the address set
   * here per venue (default: the pinned `MORPHO_BLUE.address` on OTHER_VENUE_ADDR only; `null` reverts); a Morpho Blue
   * mock at that pinned address answers `position(id, account)` and `idToMarketParams(id)` from the SAME per-asset
   * store the venue views read, with each collateral in its pinned market (`MORPHO_BLUE.marketIds`). Borrow shares
   * are the debt × 1e6 (Morpho's virtual-share scale), so they are zero exactly when the market owes nothing and a
   * repay moves them.
   */
  morphoOfVenue = new Map<string, Address | null>([[OTHER_VENUE_ADDR.toLowerCase(), MORPHO_BLUE.address as Address]]);
  /** `${venue}:${asset}` (lowercase) → what `venue.marketIdOf(asset)` answers instead of the pinned id. */
  morphoMarketIdOverrides = new Map<string, Hex>();
  /** `${account}:${asset}` (lowercase) → fields of `Morpho.position` that answer instead of the store's. */
  morphoPositionOverrides = new Map<string, { borrowShares?: bigint; collateral?: bigint }>();
  /** `${venue}:${functionName}` (lowercase) → answers given one per call, before any override (a value moving between reads). */
  venueAnswerQueues = new Map<string, bigint[]>();

  constructor(
    private readonly chain: MockChain,
    private readonly opts: MockOilskinOptions
  ) {
    this.usdc = opts.usdc ?? USDC;
  }

  grant(keeper: Address, target: Address, selector: Hex, over: Partial<MockGrant> = {}): void {
    this.grants.set(`${keeper}:${target}:${selector}`.toLowerCase(), {
      active: true,
      allowCallback: true,
      expiry: 4_102_444_800,
      ...over,
    });
  }
  revoke(keeper: Address, target: Address, selector: Hex): void {
    this.grants.delete(`${keeper}:${target}:${selector}`.toLowerCase());
  }
  isGranted(keeper: Address, target: Address, selector: Hex): boolean {
    const g = this.grants.get(`${keeper}:${target}:${selector}`.toLowerCase());
    return g !== undefined && g.active;
  }
  /** Ids on the direct venue, and a `PositionsUnreadable` fault per account for its `positionsOf`. */
  directIds = new Set<bigint>();
  directFault = new Map<string, Hex>();
  /**
   * Direct-venue ids a stranger minted to the account (Next up 32): listed AFTER the venue's own staked ids, as the
   * real `positionsOf` lists the unstaked window after its record, and `positionRange` says they are not staked.
   */
  directStrangers = new Set<bigint>();
  /** Held by the account but left out of the direct venue's `positionsOf` — past its enumeration window (RT-20261129-11, F2). */
  directUnlisted = new Set<bigint>();

  /** Positions on the DIRECT venue: closable by the mock router like any other, listed only there. */
  setDirectPositions(account: Address, list: { id: bigint; poolId: Hex }[]): void {
    const key = account.toLowerCase();
    const kept = (this.positions.get(key) ?? []).filter((p) => !this.directIds.has(p.id));
    for (const p of list) this.directIds.add(p.id);
    this.positions.set(key, [...kept, ...list]);
  }

  /**
   * RT-20261129-11 (Next up 119): the direct venue's `LpMinted(account, positionId, …, staked)` log for a mint it made for
   * `account` — what the keeper's mint record reads. Emitted from LP_VENUE_DIRECT_ADDR at the chain's current block.
   */
  emitLpMinted(account: Address, id: bigint, staked = false, from: Address = LP_VENUE_DIRECT_ADDR): void {
    const topics = encodeEventTopics({ abi: directLpVenueAbi, eventName: "LpMinted", args: { account, positionId: id } }) as Hex[];
    const data = encodeAbiParameters(
      [{ type: "int24" }, { type: "int24" }, { type: "uint128" }, { type: "uint256" }, { type: "uint256" }, { type: "bool" }],
      [-100, 100, 1_000n, 0n, 0n, staked]
    );
    this.chain.logs.push({ address: from, topics, data, blockNumber: this.chain.blockNumber, logIndex: this.chain.logs.length });
  }

  setPositions(account: Address, list: { id: bigint; poolId: Hex }[]): void {
    const key = account.toLowerCase();
    const direct = (this.positions.get(key) ?? []).filter((p) => this.directIds.has(p.id));
    this.positions.set(key, [...list, ...direct]);
    // Next up 70: a fixture-seeded id is a Base position — the book every builder fixture before the two-book split was
    // written against. A cross-chain loop id is said so by `setBook`.
    for (const p of list) this.lpOnlyIds.delete(`${key}:${p.id}`);
  }
  /** Next up 70: the book of an id, exactly (`true` = the cross-chain loop's, `false` = a Base position's). */
  setBook(account: Address, id: bigint, lpOnly: boolean): void {
    this.books.set(`${account.toLowerCase()}:${id}`, lpOnly);
  }
  /** Make the venue REFUSE to enumerate this account: `positionsOf` reverts `EnumerationAmbiguous(code, index, 0x)` (slice A). */
  setPositionsFault(account: Address, fault: { code: number; index: bigint } | null): void {
    if (fault) this.positionsFault.set(account.toLowerCase(), fault);
    else this.positionsFault.delete(account.toLowerCase());
  }
  setUsdc(account: Address, amount: bigint): void {
    this.usdcBalances.set(account.toLowerCase(), amount);
  }
  /** Convenience: what this id is worth in USDC when closed. */
  setCloseYield(id: bigint, usdc: bigint, other = 0n): void {
    this.closeYield.set(id, { usdc, other });
  }
  yieldOf(id: bigint): CloseYield {
    return this.closeYield.get(id) ?? this.defaultCloseYield;
  }
  tokensOf(poolId: Hex): { token0: Address; token1: Address; pool: Address } {
    return this.poolTokens.get(poolId) ?? { token0: this.usdc, token1: OTHER_TOKEN, pool: POOL_ADDR };
  }
  get registry(): Address {
    return this.opts.registry ?? REGISTRY_ADDR;
  }
  get aaveVenue(): Address {
    return this.opts.aaveVenue ?? AAVE_VENUE_ADDR;
  }
  /**
   * Point `asset` at `venue` in the mock registry and remember the venue it replaced in
   * `previousVenues`, exactly what `acceptVenue` does on chain (audit wave 2, M-HIGH-1).
   * Pass `remember: false` to model a registry that was DEPLOYED pointing there.
   */
  setVenue(asset: Address, venue: Address, remember = true): void {
    const key = asset.toLowerCase();
    const previous = this.venueOf.get(key) ?? this.aaveVenue;
    if (remember && previous.toLowerCase() !== venue.toLowerCase()) {
      const list = this.previousVenuesOf.get(key) ?? [];
      if (!list.some((v) => v.toLowerCase() === previous.toLowerCase())) list.push(previous);
      this.previousVenuesOf.set(key, list.filter((v) => v.toLowerCase() !== venue.toLowerCase()));
    }
    this.venueOf.set(key, venue);
  }
  setPreviousVenues(asset: Address, venues: Address[]): void {
    this.previousVenuesOf.set(asset.toLowerCase(), [...venues]);
  }
  setEnabled(asset: Address, enabled: boolean): void {
    this.enabledAssets.set(asset.toLowerCase(), enabled);
  }
  /** What `venue.PROVIDER()` answers; `null` makes the call revert (a venue with no such view). */
  setVenueProvider(venue: Address, provider: Address | null): void {
    this.venueProviders.set(venue.toLowerCase(), provider);
  }
  /** Make one ICollateralVenue view on one venue revert — for every asset, or only when called about `asset`. */
  failVenueCall(venue: Address, functionName: string, asset?: Address): void {
    this.venueFaults.add((asset ? `${venue}:${functionName}:${asset}` : `${venue}:${functionName}`).toLowerCase());
  }
  /** Make one ICollateralVenue view on one venue answer a fixed word (a venue that lies). */
  overrideVenueAnswer(venue: Address, functionName: string, value: bigint): void {
    this.venueOverrides.set(`${venue}:${functionName}`.toLowerCase(), value);
  }
  failRegistryCall(functionName: string, asset: Address): void {
    this.registryFaults.add(`${functionName}:${asset}`.toLowerCase());
  }
  /** A Morpho-style position for `account` in `asset`'s market on every non-Aave mock venue. */
  setMorphoPosition(account: Address, asset: Address, pos: MockMorphoPosition): void {
    const a = account.toLowerCase();
    if (!this.morpho.positions.has(a)) this.morpho.positions.set(a, new Map());
    this.morpho.positions.get(a)!.set(asset.toLowerCase(), { ...pos });
  }
  /** The Morpho market's oracle price for `asset` (USDC per unit, 8 decimals). */
  setMorphoPrice(asset: Address, price8: bigint): void {
    this.morpho.price8.set(asset.toLowerCase(), price8);
  }
  setMorphoLltv(asset: Address, bps: bigint): void {
    this.morpho.lltvBps.set(asset.toLowerCase(), bps);
  }
  /** What `venue.MORPHO()` answers; `null` makes it revert (a venue that is not Morpho-shaped). */
  setMorphoOfVenue(venue: Address, morpho: Address | null): void {
    this.morphoOfVenue.set(venue.toLowerCase(), morpho);
  }
  /** Make `venue.marketIdOf(asset)` answer `id` (a venue that names the wrong market). */
  setVenueMarketId(venue: Address, asset: Address, id: Hex): void {
    this.morphoMarketIdOverrides.set(`${venue}:${asset}`.toLowerCase(), id);
  }
  /** Answer `functionName` on `venue` with these values, one per call, then fall back to the usual answer. */
  queueVenueAnswers(venue: Address, functionName: string, values: bigint[]): void {
    this.venueAnswerQueues.set(`${venue}:${functionName}`.toLowerCase(), [...values]);
  }
  /** Make Morpho's own `position(·, account)` answer these fields for `asset`'s market (Morpho disagreeing with the venue). */
  overrideMorphoPosition(account: Address, asset: Address, fields: { borrowShares?: bigint; collateral?: bigint }): void {
    this.morphoPositionOverrides.set(`${account}:${asset}`.toLowerCase(), fields);
  }
  /** The pinned Morpho market id of a collateral asset, or the zero id. */
  pinnedMarketId(asset: string): Hex {
    const sym = COLLATERAL_SYMBOLS.find((s) => COLLATERAL_ASSETS[s].address.toLowerCase() === asset.toLowerCase());
    const id = sym ? (MORPHO_BLUE.marketIds as Record<string, string>)[`${sym}_USDC`] : undefined;
    return (id ?? "0x" + "00".repeat(32)) as Hex;
  }
  private assetOfMarket(id: string): string | null {
    for (const s of COLLATERAL_SYMBOLS) {
      const a = COLLATERAL_ASSETS[s].address.toLowerCase();
      if (this.pinnedMarketId(a).toLowerCase() === id.toLowerCase()) return a;
    }
    return null;
  }
  morphoPosition(account: Address, asset: Address): MockMorphoPosition {
    return this.morpho.positions.get(account.toLowerCase())?.get(asset.toLowerCase()) ?? { collateral: 0n, debt: 0n };
  }
  private morphoPrice8(asset: string): bigint {
    return this.morpho.price8.get(asset) ?? this.chain.reserves.get(asset)?.aavePrice ?? 0n;
  }
  private assetDecimals(asset: string): number {
    return this.chain.reserves.get(asset)?.decimals ?? this.tokenDecimals.get(asset) ?? 18;
  }
  /** Worst-market health factor, WAD, as `MorphoBlueVenue._healthFactor` computes it; MAX with no debt. */
  morphoHealthFactor(account: Address): bigint {
    let worst = MAX_UINT256;
    for (const [asset, pos] of this.morpho.positions.get(account.toLowerCase()) ?? []) {
      if (pos.debt === 0n) continue;
      const value8 = (pos.collateral * this.morphoPrice8(asset)) / 10n ** BigInt(this.assetDecimals(asset));
      const maxBorrow8 = (value8 * (this.morpho.lltvBps.get(asset) ?? 0n)) / 10_000n;
      const debt8 = pos.debt * 100n; // USDC 6 dp → 8 dp
      const hf = (maxBorrow8 * 10n ** 18n) / debt8;
      if (hf < worst) worst = hf;
    }
    return worst;
  }
  morphoDebt(account: Address): bigint {
    let total = 0n;
    for (const pos of (this.morpho.positions.get(account.toLowerCase()) ?? new Map<string, MockMorphoPosition>()).values()) total += pos.debt;
    return total;
  }
  /** `[venueOf(asset), ...previousVenues(asset)]` as the router's `_exitVenues` reads them, no duplicates. */
  exitVenues(asset: Address): Address[] {
    const key = asset.toLowerCase();
    const current = this.venueOf.get(key) ?? this.aaveVenue;
    const list = [current];
    for (const v of this.previousVenuesOf.get(key) ?? []) if (!list.some((x) => x.toLowerCase() === v.toLowerCase())) list.push(v);
    return list;
  }
  /** One venue's book for the account: what it owes there, its health factor there, and the collateral it holds there. */
  bookOf(venue: Address, account: Address, asset: Address): { venue: Address; kind: "aave" | "other"; owed: bigint; hf: bigint; collateral: bigint } {
    const acct = account.toLowerCase();
    if (this.isAaveKind(venue.toLowerCase())) {
      const user = this.chain.users.get(acct)?.get(this.usdc.toLowerCase());
      const held = this.chain.users.get(acct)?.get(asset.toLowerCase())?.aTokenBalance ?? 0n;
      return { venue, kind: "aave", owed: user ? user.variableDebt + user.stableDebt : 0n, hf: this.chain.accountData(account)[5], collateral: held };
    }
    const pos = this.morphoPosition(account, asset);
    return { venue, kind: "other", owed: pos.debt, hf: this.morphoHealthFactor(account), collateral: pos.collateral };
  }
  private isAaveKind(venue: string): boolean {
    const provider = this.venueProviders.has(venue) ? this.venueProviders.get(venue) : (AAVE_V3.poolAddressesProvider as Address);
    return !!provider && provider.toLowerCase() === AAVE_V3.poolAddressesProvider.toLowerCase();
  }

  install(accounts: Address[]): void {
    const c = this.chain.contracts;
    this.installedAccounts.push(...accounts);
    // The factory made every installed account (Next up 50): accountOf(owner) is the account whose owner() it is.
    c.set(FACTORY.toLowerCase(), (data) => {
      const { functionName, args } = decodeFunctionData({ abi: oilskinAccountFactoryAbi, data });
      if (functionName !== "accountOf") throw revert("mock factory: not callable");
      const [owner] = args as unknown as [Address];
      const made = this.installedAccounts.find((a) => this.ownerOf(a).toLowerCase() === owner.toLowerCase());
      return encodeFunctionResult({ abi: oilskinAccountFactoryAbi, functionName, result: made ?? ("0x" + "00".repeat(20)) as Address });
    });
    c.set(this.opts.router.toLowerCase(), (data) => {
      const { functionName } = decodeFunctionData({ abi: strategyRouterAbi, data });
      if (functionName === "USDC") return encodeFunctionResult({ abi: strategyRouterAbi, functionName, result: this.usdc });
      if (functionName === "LP_VENUE") return encodeFunctionResult({ abi: strategyRouterAbi, functionName, result: this.opts.lpVenue });
      if (functionName === "LP_VENUE_DIRECT") {
        return encodeFunctionResult({ abi: strategyRouterAbi, functionName, result: this.opts.lpVenueDirect ?? ("0x" + "00".repeat(20)) as Address });
      }
      if (functionName === "REGISTRY") return encodeFunctionResult({ abi: strategyRouterAbi, functionName, result: this.registry });
      if (functionName === "CCTP_MESSENGER") return encodeFunctionResult({ abi: strategyRouterAbi, functionName, result: this.cctpMessenger });
      if (functionName === "solanaRecipient") {
        const { args } = decodeFunctionData({ abi: strategyRouterAbi, data });
        const [acct] = args as unknown as [Address];
        return encodeFunctionResult({ abi: strategyRouterAbi, functionName, result: this.solanaRecipients.get(acct.toLowerCase()) ?? (("0x" + "00".repeat(32)) as `0x${string}`) });
      }
      if (functionName === "keeperAssetAllowed") {
        if (this.keeperFlagUnreadable) throw revert("mock router: keeperAssetAllowed unreadable");
        const { args } = decodeFunctionData({ abi: strategyRouterAbi, data });
        const [, asset] = args as unknown as [Address, Address];
        return encodeFunctionResult({ abi: strategyRouterAbi, functionName, result: !this.keeperRevoked.has(asset.toLowerCase()) });
      }
      if (functionName === "lpOnlyId") {
        // Next up 70: which book an id is. Per account (one `OilskinAccount` per owner, so a fixture is one book):
        //   · a fixture that GRANTED `closeLpAndBurn` for the account is exercising the cross-chain loop -> the loop's book;
        //   · every other fixture is a Base book (every builder fixture before the two-book split).
        // `setBook` states an id's book explicitly, either way.
        if (this.lpOnlyUnreadable) throw revert("mock router: lpOnlyId unreadable");
        const { args } = decodeFunctionData({ abi: strategyRouterAbi, data });
        const [acct, id] = args as unknown as [Address, bigint];
        const k = `${acct.toLowerCase()}:${id}`;
        const burnRung = [...this.grants.keys()].some((g) => g.includes(GRANT_SELECTORS["StrategyRouter.closeLpAndBurn"].toLowerCase()));
        return encodeFunctionResult({ abi: strategyRouterAbi, functionName, result: this.books.get(k) ?? (this.lpOnlyIds.has(k) || burnRung) });
      }
      throw revert("mock router: not callable directly");
    });
    if (this.opts.lpVenueDirect) {
      c.set(this.opts.lpVenueDirect.toLowerCase(), (data) => {
        const { functionName, args } = decodeFunctionData({ abi: directLpVenueAbi, data });
        if (functionName === "positionsOf") {
          const [acct] = args as [Address];
          const fault = this.directFault.get(acct.toLowerCase());
          if (fault) throw revertWith(encodeErrorResult({ abi: directLpVenueAbi, errorName: "PositionsUnreadable", args: [fault] }));
          const listed = (this.positions.get(acct.toLowerCase()) ?? []).filter((p) => this.directIds.has(p.id) && !this.directUnlisted.has(p.id)).map((p) => p.id);
          const mine = [...listed.filter((id) => !this.directStrangers.has(id)), ...listed.filter((id) => this.directStrangers.has(id))];
          return encodeFunctionResult({ abi: lpVenueAbi, functionName, result: mine });
        }
        if (functionName === "ownedPool") {
          const [id, acct] = args as [bigint, Address];
          const p = (this.positions.get(acct.toLowerCase()) ?? []).find((x) => x.id === id && this.directIds.has(id));
          return encodeFunctionResult({ abi: lpVenueAbi, functionName, result: p ? [p.poolId, true] : [("0x" + "00".repeat(32)) as Hex, false] });
        }
        if (functionName === "positionRange") {
          const [id, acct] = args as [bigint, Address];
          const held = (this.positions.get(acct.toLowerCase()) ?? []).some((x) => x.id === id && this.directIds.has(id));
          return encodeFunctionResult({ abi: directLpVenueAbi, functionName, result: [0, 0, 1n, held && !this.directStrangers.has(id)] });
        }
        if (functionName === "unstakedOverflow") {
          // Every direct id here is staked; the mock never pads an account with a stranger's tokens.
          return encodeFunctionResult({ abi: directLpVenueAbi, functionName, result: [0n, 0n] });
        }
        if (functionName === "poolOf") {
          // The NFT's owner: the GAUGE for a staked id — never the account. `ownedPool` is the question.
          const [id] = args as [bigint];
          for (const list of this.positions.values()) {
            const p = list.find((x) => x.id === id && this.directIds.has(id));
            if (p) return encodeFunctionResult({ abi: lpVenueAbi, functionName, result: [p.poolId, DIRECT_GAUGE_ADDR] });
          }
          return encodeFunctionResult({ abi: lpVenueAbi, functionName, result: [("0x" + "00".repeat(32)) as Hex, ("0x" + "00".repeat(20)) as Address] });
        }
        if (functionName === "poolSqrtPriceX96") {
          const [poolId] = args as [Hex];
          const price = this.poolPrices.get(poolId);
          if (price === undefined) throw revert("mock direct venue: unknown pool");
          return encodeFunctionResult({ abi: lpVenueAbi, functionName, result: price });
        }
        if (functionName === "poolTokens") {
          const [poolId] = args as [Hex];
          const t = this.tokensOf(poolId);
          return encodeFunctionResult({ abi: lpVenueAbi, functionName, result: [t.token0, t.token1, t.pool] });
        }
        throw revert("mock direct venue: not callable directly");
      });
    }
    c.set(this.registry.toLowerCase(), (data) => {
      const { functionName, args } = decodeFunctionData({ abi: collateralRegistryAbi, data });
      const [asset] = args as [Address];
      if (this.registryFaults.has(`${functionName}:${asset}`.toLowerCase())) throw revert(`mock registry: ${functionName} fault`);
      if (functionName === "isEnabled") {
        return encodeFunctionResult({ abi: collateralRegistryAbi, functionName, result: this.enabledAssets.get(asset.toLowerCase()) ?? false });
      }
      if (functionName === "venueOf") {
        return encodeFunctionResult({ abi: collateralRegistryAbi, functionName, result: this.venueOf.get(asset.toLowerCase()) ?? this.aaveVenue });
      }
      if (functionName === "previousVenues") {
        return encodeFunctionResult({ abi: collateralRegistryAbi, functionName, result: this.previousVenuesOf.get(asset.toLowerCase()) ?? [] });
      }
      throw revert("mock registry: unsupported");
    });
    this.installVenue(this.aaveVenue);
    this.venueProviders.set(OTHER_VENUE_ADDR.toLowerCase(), null);
    this.installVenue(OTHER_VENUE_ADDR);
    this.installDeadVenue(DEAD_VENUE_ADDR);
    this.installMorphoBlue();
    c.set(this.opts.lpVenue.toLowerCase(), (data) => {
      const { functionName, args } = decodeFunctionData({ abi: lpVenueAbi, data });
      if (functionName === "positionsOf") {
        const [acct] = args as [Address];
        const fault = this.positionsFault.get(acct.toLowerCase());
        if (fault) throw revertWith(encodeErrorResult({ abi: lpVenueAbi, errorName: "EnumerationAmbiguous", args: [fault.code, fault.index, "0x"] }));
        return encodeFunctionResult({ abi: lpVenueAbi, functionName, result: (this.positions.get(acct.toLowerCase()) ?? []).filter((p) => !this.directIds.has(p.id)).map((p) => p.id) });
      }
      if (functionName === "poolOf") {
        const [id] = args as [bigint];
        for (const [acct, list] of this.positions) {
          const p = list.find((x) => x.id === id && !this.directIds.has(id));
          if (p) return encodeFunctionResult({ abi: lpVenueAbi, functionName, result: [p.poolId, acct as Address] });
        }
        throw revert("mock venue: unknown id");
      }
      if (functionName === "ownedPool") {
        const [id, acct] = args as [bigint, Address];
        const p = (this.positions.get(acct.toLowerCase()) ?? []).find((x) => x.id === id && !this.directIds.has(id));
        return encodeFunctionResult({ abi: lpVenueAbi, functionName, result: p ? [p.poolId, true] : [("0x" + "00".repeat(32)) as Hex, false] });
      }
      if (functionName === "poolSqrtPriceX96") {
        const [poolId] = args as [Hex];
        const price = this.poolPrices.get(poolId);
        if (price === undefined) throw revert("mock venue: unknown pool");
        return encodeFunctionResult({ abi: lpVenueAbi, functionName, result: price });
      }
      if (functionName === "poolTokens") {
        const [poolId] = args as [Hex];
        if (this.poolPrices.get(poolId) === undefined && !this.poolTokens.has(poolId)) throw revert("mock venue: unknown pool");
        const t = this.tokensOf(poolId);
        return encodeFunctionResult({ abi: lpVenueAbi, functionName, result: [t.token0, t.token1, t.pool] });
      }
      throw revert("mock venue: not callable directly");
    });
    c.set(this.usdc.toLowerCase(), (data) => this.erc20Call(this.usdc, data));
    c.set(OTHER_TOKEN.toLowerCase(), (data) => this.erc20Call(OTHER_TOKEN, data));
    c.set(POOL_ADDR.toLowerCase(), (data) => {
      const { functionName } = decodeFunctionData({ abi: clPoolAbi, data });
      if (functionName !== "tickSpacing") throw revert("mock pool");
      return encodeFunctionResult({ abi: clPoolAbi, functionName, result: this.tickSpacing.get(POOL_ADDR.toLowerCase()) ?? 200 });
    });
    for (const account of accounts) {
      c.set(account.toLowerCase(), (data, from) => this.accountCall(account, data, from, false));
    }
    this.chain.onSendRawTransaction = async (raw) => {
      const tx = parseTransaction(raw);
      const from = (await recoverTransactionAddress({ serializedTransaction: raw as never })) as Address;
      this.txFrom.push(from);
      const hash = keccak256(raw);
      this.chain.minedTxs.set(hash.toLowerCase(), { raw, from, blockNumber: this.chain.blockNumber });
      const to = (tx.to ?? "0x").toLowerCase();
      if (!accounts.some((a) => a.toLowerCase() === to)) {
        this.chain.receipts.set(hash.toLowerCase(), { status: "0x0", blockNumber: this.chain.blockNumber });
        return hash;
      }
      let status: "0x1" | "0x0" = "0x1";
      this.pendingLogs = [];
      if (this.failNextTx) {
        this.failNextTx = false;
        status = "0x0";
      } else {
        try {
          this.accountCall(to as Address, tx.data as Hex, from, true);
        } catch {
          status = "0x0";
        }
      }
      this.chain.receipts.set(hash.toLowerCase(), {
        status,
        blockNumber: this.chain.blockNumber,
        logs: status === "0x1" ? [...this.pendingLogs] : [],
      });
      // RT-20261126-35: a mined transaction's logs are what eth_getLogs answers too, under its own hash.
      if (status === "0x1") for (const l of this.pendingLogs) this.chain.logs.push({ ...l, logIndex: this.chain.logs.length, txHash: hash });
      this.pendingLogs = [];
      this.chain.txCount.set(from.toLowerCase(), (this.chain.txCount.get(from.toLowerCase()) ?? 0) + 1);
      return hash;
    };
  }

  /**
   * Put a venue contract at `venue`. `PROVIDER()` answers per `setVenueProvider` (Aave's by
   * default; `null` reverts). The ICollateralVenue views answer from the chain's Aave state when
   * the provider is the shared Aave one (an `AaveV3Venue` over the pool the keeper reads), and from
   * the isolated-market `morpho` state otherwise.
   */
  installVenue(venue: Address): void {
    const key = venue.toLowerCase();
    const abi = [...aaveVenueAbi, ...collateralVenueAbi, ...morphoVenueViewsAbi] as const;
    this.chain.contracts.set(key, (data: Hex) => {
      const { functionName, args } = decodeFunctionData({ abi, data });
      const fnKey = `${key}:${functionName}`.toLowerCase();
      if (this.venueFaults.has(fnKey)) throw revert(`mock venue: ${functionName} fault`);
      if ((args ?? []).some((a) => typeof a === "string" && this.venueFaults.has(`${fnKey}:${a}`.toLowerCase()))) throw revert(`mock venue: ${functionName} fault`);
      const queued = this.venueAnswerQueues.get(fnKey)?.shift();
      const override = queued ?? this.venueOverrides.get(fnKey);
      if (functionName === "MORPHO") {
        const m = this.morphoOfVenue.get(key);
        if (!m) throw revert("mock venue: no MORPHO() here");
        return encodeFunctionResult({ abi, functionName, result: m });
      }
      if (functionName === "collaterals") {
        if (!this.morphoOfVenue.get(key)) throw revert("mock venue: no collaterals() here");
        // Like the mainnet deploy: one venue over every collateral's market (Deploy.s.sol defaultMorphoMarketIds).
        return encodeFunctionResult({ abi, functionName, result: COLLATERAL_SYMBOLS.map((s) => getAddress(COLLATERAL_ASSETS[s].address) as Address) });
      }
      if (functionName === "marketIdOf") {
        if (!this.morphoOfVenue.get(key)) throw revert("mock venue: no marketIdOf() here");
        const [asset] = args as [Address];
        const id = this.morphoMarketIdOverrides.get(`${key}:${asset}`.toLowerCase()) ?? this.pinnedMarketId(asset);
        return encodeFunctionResult({ abi, functionName, result: id });
      }
      if (functionName === "PROVIDER") {
        const provider = this.venueProviders.has(key) ? this.venueProviders.get(key) : (AAVE_V3.poolAddressesProvider as Address);
        if (provider === null || provider === undefined) throw revert("mock venue: no PROVIDER() here");
        return encodeFunctionResult({ abi, functionName, result: provider });
      }
      if (functionName === "enabled") return encodeFunctionResult({ abi, functionName, result: this.venueEnabled.get(key) ?? true });
      const aave = this.isAaveKind(key);
      if (functionName === "healthFactor") {
        const [acct] = args as [Address];
        const hf = override ?? (aave ? this.chain.accountData(acct)[5] : this.morphoHealthFactor(acct));
        return encodeFunctionResult({ abi, functionName, result: hf });
      }
      if (functionName === "debt") {
        const [acct, asset] = args as [Address, Address];
        let owed: bigint;
        if (aave) {
          const u = this.chain.users.get(acct.toLowerCase())?.get(asset.toLowerCase());
          owed = u ? u.stableDebt + u.variableDebt : 0n;
        } else {
          owed = asset.toLowerCase() === this.usdc.toLowerCase() ? this.morphoDebt(acct) : 0n;
        }
        return encodeFunctionResult({ abi, functionName, result: override ?? owed });
      }
      if (functionName === "collateral") {
        const [acct, asset] = args as [Address, Address];
        const held = aave ? (this.chain.users.get(acct.toLowerCase())?.get(asset.toLowerCase())?.aTokenBalance ?? 0n) : this.morphoPosition(acct, asset).collateral;
        return encodeFunctionResult({ abi, functionName, result: override ?? held });
      }
      if (functionName === "liquidationThresholdBps") {
        const [asset] = args as [Address];
        const lt = aave ? (this.chain.reserves.get(asset.toLowerCase())?.liquidationThresholdBps ?? 0n) : (this.morpho.lltvBps.get(asset.toLowerCase()) ?? 0n);
        return encodeFunctionResult({ abi, functionName, result: override ?? lt });
      }
      throw revert("mock venue: unsupported");
    });
  }

  /** Next up 118: Morpho Blue at its pinned address, answering from the per-asset store (see `morphoOfVenue`). */
  installMorphoBlue(): void {
    this.chain.contracts.set(MORPHO_BLUE.address.toLowerCase(), (data: Hex) => {
      const { functionName, args } = decodeFunctionData({ abi: morphoBlueAbi, data });
      if (this.venueFaults.has(`${MORPHO_BLUE.address}:${functionName}`.toLowerCase())) throw revert(`mock morpho: ${functionName} fault`);
      const [id] = args as [Hex];
      const asset = this.assetOfMarket(id);
      if (functionName === "idToMarketParams") {
        const zero = ("0x" + "00".repeat(20)) as Address;
        if (!asset) return encodeFunctionResult({ abi: morphoBlueAbi, functionName, result: [zero, zero, zero, zero, 0n] });
        const lltv = (this.morpho.lltvBps.get(asset) ?? 0n) * 10n ** 14n;
        return encodeFunctionResult({ abi: morphoBlueAbi, functionName, result: [this.usdc, getAddress(asset) as Address, zero, zero, lltv] });
      }
      const [, acct] = args as [Hex, Address];
      const pos = asset ? this.morphoPosition(acct, asset as Address) : { collateral: 0n, debt: 0n };
      const o = asset ? this.morphoPositionOverrides.get(`${acct}:${asset}`.toLowerCase()) : undefined;
      const borrowShares = o?.borrowShares ?? pos.debt * 1_000_000n;
      return encodeFunctionResult({ abi: morphoBlueAbi, functionName: "position", result: [0n, borrowShares, o?.collateral ?? pos.collateral] });
    });
  }

  /** A contract that reverts on every call — a venue address the reader cannot talk to. */
  installDeadVenue(venue: Address): void {
    this.chain.contracts.set(venue.toLowerCase(), () => {
      throw revert("dead venue: no such function");
    });
  }

  private erc20Call(token: Address, data: Hex): Hex {
    const { functionName, args } = decodeFunctionData({ abi: erc20BalanceAbi, data });
    if (functionName === "balanceOf") {
      const [acct] = args as [Address];
      if (token.toLowerCase() !== this.usdc.toLowerCase()) return encodeFunctionResult({ abi: erc20BalanceAbi, functionName, result: 0n });
      return encodeFunctionResult({ abi: erc20BalanceAbi, functionName, result: this.usdcBalances.get(acct.toLowerCase()) ?? 0n });
    }
    if (functionName === "decimals") {
      const d = token.toLowerCase() === this.usdc.toLowerCase() ? 6 : (this.tokenDecimals.get(token.toLowerCase()) ?? 18);
      return encodeFunctionResult({ abi: erc20BalanceAbi, functionName, result: d });
    }
    throw revert("mock token");
  }

  private accountCall(account: Address, data: Hex, from: Address | undefined, mutate: boolean): Hex {
    const { functionName, args } = decodeFunctionData({ abi: oilskinAccountAbi, data });
    if (functionName === "owner") return encodeFunctionResult({ abi: oilskinAccountAbi, functionName, result: this.ownerOf(account) });
    if (functionName === "grantOf") {
      const [keeper, target, selector] = args as [Address, Address, Hex];
      const g = this.grants.get(`${keeper}:${target}:${selector}`.toLowerCase());
      return encodeFunctionResult({
        abi: oilskinAccountAbi,
        functionName,
        result: [g?.active === true, 0n, 0n, 86400, g?.expiry ?? 0, 0, g?.allowCallback === true],
      });
    }
    if (functionName === "execAsKeeper") {
      const [calls] = args as unknown as [{ target: Address; value: bigint; data: Hex; callback: boolean }[]];
      const keeper = (from ?? "0x0000000000000000000000000000000000000000") as Address;
      const rec = { account, from: keeper, calls: [] as { target: Address; selector: Hex }[], mutate };
      const results: Hex[] = [];
      // Snapshot so a dry run never mutates.
      const snap = mutate ? null : this.snapshot();
      try {
        for (const call of calls) {
          const selector = call.data.slice(0, 10) as Hex;
          rec.calls.push({ target: call.target, selector });
          const g = this.grants.get(`${keeper}:${call.target}:${selector}`.toLowerCase());
          if (!g?.active) {
            throw revertWith(encodeErrorResult({ abi: oilskinAccountAbi, errorName: "NotGranted", args: [keeper, call.target, selector] }));
          }
          // The account reads the GRANT's allowCallback, never the call's flag:
          // the router must act back on the account, so a grant without it is a
          // NotActivePeripheral revert raised inside the router's frame.
          if (!g.allowCallback) {
            throw revertWith(encodeErrorResult({ abi: oilskinAccountAbi, errorName: "NotActivePeripheral" }));
          }
          results.push(this.runRootCall(account, call.target, call.data, mutate));
        }
      } finally {
        if (snap) this.restore(snap);
        this.executed.push(rec);
      }
      return encodeFunctionResult({ abi: oilskinAccountAbi, functionName, result: results });
    }
    throw revert("mock account: unsupported");
  }

  private runRootCall(account: Address, target: Address, data: Hex, mutate = false): Hex {
    const acct = account.toLowerCase();
    if (target.toLowerCase() !== this.opts.router.toLowerCase()) {
      // After D5 the keeper's ONLY root call is StrategyRouter.unwind. Anything
      // else means a plan reached outside the single signed grant.
      throw revert(`mock: unknown root target ${target}`);
    }
    const { functionName, args } = decodeFunctionData({ abi: strategyRouterAbi, data });
    if (functionName === "closeLpAndBurn") return this.runBurn(account, args as never);
    if (functionName !== "unwind") throw revert("mock router: only unwind or closeLpAndBurn");
    const [p] = args as unknown as [
      {
        collateralAsset: Address;
        positionIds: readonly bigint[];
        band: { minSqrtPriceX96: bigint; maxSqrtPriceX96: bigint };
        swap: { quotedIn: bigint; quotedOut: bigint; maxSlippageBps: number; routeData: Hex };
        repayAmount: bigint;
        withdrawAmount: bigint;
        deadline: bigint;
      },
    ];
    if (p.deadline < this.chain.nowS) throw revertWith(encodeErrorResult({ abi: strategyRouterAbi, errorName: "Expired", args: [p.deadline] }));
    this.unwindNamed.push({ asset: p.collateralAsset, mutate });
    if (this.keeperPaused.has(p.collateralAsset.toLowerCase())) {
      throw revertWith(encodeErrorResult({ abi: strategyRouterAbi, errorName: "KeeperAssetNotAllowed", args: [account, p.collateralAsset] }));
    }
    if (p.withdrawAmount !== 0n) throw revert("mock router: keeper must not withdraw");
    // KeeperTwapGuard (RC-2): the venue refuses a keeper's close while the pool's live tick is far from its average.
    if (this.twapGuard && p.positionIds.length > 0) {
      const g = this.twapGuard;
      throw revertWith(g.kind === "far" ? encodeErrorResult({ abi: lpVenueAbi, errorName: "SpotFarFromTwap", args: [g.pool, g.spotTick, g.twapTick, 500] }) : encodeErrorResult({ abi: lpVenueAbi, errorName: "TwapUnavailable", args: [g.pool] }));
    }
    if (this.routerGuard && p.positionIds.length > 0) {
      const g = this.routerGuard;
      throw revertWith(encodeErrorResult({ abi: strategyRouterAbi, errorName: g.name, args: g.args as never }));
    }

    let usdcFromLp = 0n;
    let closedCount = 0;
    let failedCount = 0;
    if (p.positionIds.length !== 0) {
      const settled = this.closeAndSettle(acct, p);
      usdcFromLp = settled.proceeds;
      closedCount = settled.closed;
      failedCount = settled.failed;
    }

    let repaid = 0n;
    if (p.repayAmount !== 0n && !this.strandRepay) {
      // The router's repay leg follows the position across EVERY venue the registry names for the
      // asset — `[venueOf, ...previousVenues]` (audit wave 2, M-HIGH-1) — repaying each one the
      // account owes, worst health factor first, until the amount (max = everything held) is spent,
      // and says which in one `VenueRepaid` per venue (RISKS §8 residual (a), closed 2026-09-09).
      const books = this.exitVenues(p.collateralAsset).map((venue) => this.bookOf(venue, account as Address, p.collateralAsset));
      let order = books.filter((b) => b.owed > 0n).sort((a, b) => (a.hf < b.hf ? -1 : a.hf > b.hf ? 1 : 0));
      if (this.repayFirstHoldingVenueOnly) {
        const first = books.find((b) => b.owed > 0n || b.collateral > 0n);
        order = first && first.owed > 0n ? [first] : [];
      }
      let remaining = p.repayAmount;
      for (const b of order) {
        const held = this.usdcBalances.get(acct) ?? 0n;
        if (held === 0n || remaining === 0n) break;
        // Next up 125: the router re-reads each venue's debt before paying it — two venues can read one book, and
        // the one an earlier venue cleared is skipped. Every non-Aave venue here reads the one Morpho store.
        const live = this.bookOf(b.venue, account as Address, p.collateralAsset).owed;
        if (live === 0n) continue;
        let amount = live < held ? live : held;
        if (amount > remaining) amount = remaining;
        if (b.kind === "aave") {
          const user = this.chain.users.get(acct)?.get(this.usdc.toLowerCase());
          if (user) user.variableDebt -= amount;
        } else {
          const pos = this.morphoPosition(account as Address, p.collateralAsset);
          this.setMorphoPosition(account as Address, p.collateralAsset, { ...pos, debt: pos.debt - amount });
        }
        this.usdcBalances.set(acct, held - amount);
        repaid += amount;
        remaining -= amount;
        const vTopics = encodeEventTopics({ abi: strategyRouterAbi, eventName: "VenueRepaid", args: { account: account as Address, venue: b.venue } }) as Hex[];
        const vData = encodeAbiParameters([{ type: "uint256" }], [amount]);
        this.pendingLogs.push({ address: this.opts.router, topics: vTopics, data: vData, blockNumber: this.chain.blockNumber, logIndex: this.pendingLogs.length });
      }
    }
    const [, , , , , aaveHf] = this.chain.accountData(account as Address);
    const morphoHf = this.morphoHealthFactor(account as Address);
    const hf = aaveHf < morphoHf ? aaveHf : morphoHf;
    // The router's event, exactly as the keeper's `confirm` reads it from the receipt.
    const topics = encodeEventTopics({
      abi: strategyRouterAbi,
      eventName: "LeveragedLpUnwound",
      args: { account: account as Address, collateralAsset: p.collateralAsset },
    }) as Hex[];
    const eventData = encodeAbiParameters(
      [{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }],
      [BigInt(closedCount), BigInt(failedCount), usdcFromLp, repaid, 0n, hf]
    );
    this.pendingLogs.push({ address: this.opts.router, topics, data: eventData, blockNumber: this.chain.blockNumber, logIndex: this.pendingLogs.length });
    return encodeFunctionResult({ abi: strategyRouterAbi, functionName, result: [usdcFromLp, repaid, 0n, hf] });
  }

  /**
   * `StrategyRouter.closeLpAndBurn` as the receipt shows it (D6 / A5.1): the close-and-settle leg, then the
   * router's refusals by name, then the USDC leaves the account (burned) and three events fire — the router's
   * `BurnedToSolana`, the messenger's `DepositForBurn` and the transmitter's `MessageSent` carrying the V2
   * message shared's codec builds — exactly what `confirmBurn` must find agreeing.
   */
  private runBurn(
    account: Address,
    args: [{ positionIds: readonly bigint[]; band: { minSqrtPriceX96: bigint; maxSqrtPriceX96: bigint }; swap: { quotedIn: bigint; quotedOut: bigint; maxSlippageBps: number; routeData: Hex }; burnAmount: bigint; maxFee: bigint; minFinalityThreshold: number; deadline: bigint }]
  ): Hex {
    const acct = account.toLowerCase();
    const [p] = args;
    if (p.deadline < this.chain.nowS) throw revertWith(encodeErrorResult({ abi: strategyRouterAbi, errorName: "Expired", args: [p.deadline] }));
    const recipient = this.solanaRecipients.get(acct);
    if (!recipient || /^0x0{64}$/.test(recipient)) throw revertWith(encodeErrorResult({ abi: strategyRouterAbi, errorName: "NoSolanaRecipient", args: [account] }));
    if (this.burnBaseDebt) throw revertWith(encodeErrorResult({ abi: strategyRouterAbi, errorName: "KeeperBurnWithBaseDebt", args: [account, this.burnBaseDebt.venue, this.burnBaseDebt.owed] }));
    let usdcFromLp = 0n;
    let closed = 0;
    let failed = 0;
    if (p.positionIds.length !== 0) {
      const settled = this.closeAndSettle(acct, p);
      usdcFromLp = settled.proceeds;
      closed = settled.closed;
      failed = settled.failed;
    }
    const held = this.usdcBalances.get(acct) ?? 0n;
    const MAX = (1n << 256n) - 1n;
    const burned = p.burnAmount === MAX ? held : p.burnAmount;
    if (burned === 0n) throw revertWith(encodeErrorResult({ abi: strategyRouterAbi, errorName: "ZeroAmount", args: [] }));
    if (held < burned) throw revertWith(encodeErrorResult({ abi: strategyRouterAbi, errorName: "UsdcShort", args: [burned, held] }));
    if (p.maxFee >= burned) throw revertWith(encodeErrorResult({ abi: strategyRouterAbi, errorName: "MaxFeeNotBelowAmount", args: [p.maxFee, burned] }));
    this.usdcBalances.set(acct, held - burned);
    this.cctpNonce += 1n;
    const nonce = new Uint8Array(32);
    nonce[31] = Number(this.cctpNonce & 0xffn);
    const b32 = (h: `0x${string}`) => Uint8Array.from(Buffer.from(h.slice(2), "hex"));
    const message = encodeCctpBurnMessageV2({
      version: 1,
      sourceDomain: CCTP_DOMAINS.base,
      destinationDomain: CCTP_DOMAINS.solana,
      nonce,
      sender: evmAddressToBytes32(this.cctpMessenger),
      recipient: new Uint8Array(32).fill(0xa6),
      destinationCaller: new Uint8Array(32),
      minFinalityThreshold: p.minFinalityThreshold,
      finalityThresholdExecuted: 0,
      body: { version: 1, burnToken: evmAddressToBytes32(this.usdc), mintRecipient: b32(recipient), amount: burned, messageSender: evmAddressToBytes32(account), maxFee: p.maxFee, feeExecuted: 0n, expirationBlock: this.chain.blockNumber + 7200n, hookData: new Uint8Array(0) },
    });
    const messageHex = ("0x" + Buffer.from(message).toString("hex")) as Hex;
    const push = (address: Address, topics: Hex[], data: Hex) => this.pendingLogs.push({ address, topics, data, blockNumber: this.chain.blockNumber, logIndex: this.pendingLogs.length });
    push(
      this.cctpTransmitter,
      encodeEventTopics({ abi: cctpTransmitterAbi, eventName: "MessageSent" }) as Hex[],
      encodeAbiParameters([{ type: "bytes" }], [messageHex])
    );
    push(
      this.cctpMessenger,
      encodeEventTopics({ abi: cctpMessengerAbi, eventName: "DepositForBurn", args: { burnToken: this.usdc, depositor: account, minFinalityThreshold: p.minFinalityThreshold } }) as Hex[],
      encodeAbiParameters(
        [{ type: "uint256" }, { type: "bytes32" }, { type: "uint32" }, { type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }, { type: "bytes" }],
        [burned, recipient, CCTP_DOMAINS.solana, ("0x" + "a6".repeat(32)) as Hex, ("0x" + "00".repeat(32)) as Hex, p.maxFee, "0x"]
      )
    );
    push(
      this.opts.router,
      encodeEventTopics({ abi: strategyRouterAbi, eventName: "BurnedToSolana", args: { account, recipient } }) as Hex[],
      encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "uint32" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }], [burned, p.maxFee, p.minFinalityThreshold, BigInt(closed), BigInt(failed), usdcFromLp])
    );
    return encodeFunctionResult({ abi: strategyRouterAbi, functionName: "closeLpAndBurn", result: [usdcFromLp, burned] });
  }

  /** The router's `_closeAndSettle`: venue close (per-id try/catch) then swap the non-USDC leg. */
  private closeAndSettle(
    acct: string,
    p: {
      positionIds: readonly bigint[];
      band: { minSqrtPriceX96: bigint; maxSqrtPriceX96: bigint };
      swap: { quotedIn: bigint; quotedOut: bigint; maxSlippageBps: number; routeData: Hex };
    }
  ): { proceeds: bigint; closed: number; failed: number } {
    if (p.band.minSqrtPriceX96 === 0n || p.band.maxSqrtPriceX96 === 0n || p.band.minSqrtPriceX96 > p.band.maxSqrtPriceX96) {
      throw revertWith(encodeErrorResult({ abi: lpVenueAbi, errorName: "BandRequired" }));
    }
    const list = this.positions.get(acct) ?? [];
    // Pool comes from the first id the account ACTUALLY OWNS (index 0 is not special).
    const first = p.positionIds.map((id) => list.find((x) => x.id === id)).find((x) => x !== undefined);
    if (!first) return { proceeds: 0n, closed: 0, failed: p.positionIds.length }; // every id stale: reported as failed, never a revert
    const poolId = first.poolId;
    const price = this.poolPrices.get(poolId) ?? 0n;
    if (price < p.band.minSqrtPriceX96 || price > p.band.maxSqrtPriceX96) {
      throw revertWith(encodeErrorResult({ abi: lpVenueAbi, errorName: "PriceOutOfBand", args: [price, p.band.minSqrtPriceX96, p.band.maxSqrtPriceX96] }));
    }
    let outUsdc = 0n;
    let outOther = 0n;
    const closed: bigint[] = [];
    for (const id of p.positionIds) {
      const pos = list.find((x) => x.id === id);
      if (!pos || pos.poolId !== poolId) continue; // → `failed`, not fatal
      const y = this.yieldOf(id);
      outUsdc += y.usdc;
      outOther += y.other;
      closed.push(id);
    }
    this.positions.set(acct, list.filter((x) => !closed.includes(x.id)));

    let proceeds = outUsdc;
    if (outOther > 0n) proceeds += this.swapToUsdc(outOther, p.swap);
    this.usdcBalances.set(acct, (this.usdcBalances.get(acct) ?? 0n) + proceeds);
    return { proceeds, closed: closed.length, failed: p.positionIds.length - closed.length };
  }

  /** AerodromeSwapAdapter: a RATE-derived floor on the amount actually swapped. */
  private swapToUsdc(amountIn: bigint, q: { quotedIn: bigint; quotedOut: bigint; maxSlippageBps: number }): bigint {
    if (q.quotedIn === 0n || q.quotedOut === 0n) {
      throw revertWith(encodeErrorResult({ abi: swapAdapterAbi, errorName: "ZeroQuote" }));
    }
    if (q.maxSlippageBps > 500) {
      throw revertWith(encodeErrorResult({ abi: swapAdapterAbi, errorName: "SlippageTooHigh", args: [q.maxSlippageBps, 500] }));
    }
    const atQuote = (amountIn * q.quotedOut) / q.quotedIn;
    const minOut = (atQuote * BigInt(10_000 - q.maxSlippageBps)) / 10_000n;
    if (minOut === 0n) throw revertWith(encodeErrorResult({ abi: swapAdapterAbi, errorName: "ZeroQuote" }));
    const out = (atQuote * this.swapExecutionBps) / 10_000n;
    if (out < minOut) {
      throw revertWith(encodeErrorResult({ abi: swapAdapterAbi, errorName: "InsufficientOutput", args: [out, minOut] }));
    }
    return out;
  }

  private snapshot() {
    return {
      positions: new Map([...this.positions].map(([k, v]) => [k, [...v]])),
      usdc: new Map(this.usdcBalances),
      users: structuredClone(this.chain.users),
      morpho: new Map([...this.morpho.positions].map(([k, v]) => [k, new Map([...v].map(([a, p]) => [a, { ...p }]))])),
    };
  }
  private restore(s: ReturnType<MockOilskin["snapshot"]>) {
    this.positions = s.positions;
    this.usdcBalances = s.usdc;
    this.chain.users = s.users;
    this.morpho.positions = s.morpho;
  }
}

function revert(message: string): Error & { code: number; data?: Hex } {
  return Object.assign(new Error(`execution reverted: ${message}`), { code: 3 });
}
function revertWith(data: Hex): Error & { code: number; data: Hex } {
  return Object.assign(new Error("execution reverted"), { code: 3, data });
}
