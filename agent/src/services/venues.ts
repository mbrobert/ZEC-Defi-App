import type { Hex, PublicClient } from "viem";
import { AAVE_V3, BASE_TOKENS, COLLATERAL_ASSETS, COLLATERAL_SYMBOLS, MORPHO_BLUE, isLoanDust, type CollateralSymbol } from "@zyo/shared";
import { aaveVenueAbi, collateralRegistryAbi, collateralVenueAbi, morphoBlueAbi, morphoVenueViewsAbi, strategyRouterAbi } from "../abi/oilskin.js";
import type { Address } from "../types/evm.js";
import { AbortedError, withDeadline } from "./deadline.js";

/**
 * The venue-aware reader (audit wave 2, M-HIGH-2 — the real fix).
 *
 * Until this existed the keeper valued every account through the Aave v3 pool and data provider
 * from `packages/shared` (`services/chain.ts`) and nothing else, so an asset the registry pointed
 * anywhere else — the Morpho venue after `proposeVenue` → `acceptVenue`, or a future venue — was
 * `NO_DEBT` to this process: no rung, no escalation, while the dashboard said "active". The only
 * defence was a startup fatal whenever the registry disagreed with the keeper's Aave wiring.
 *
 * This reader follows the registry instead. Once per tick (`readContext`) it reads, for every
 * collateral asset the registry knows, `venueOf(asset)`, `previousVenues(asset)` (every venue the
 * asset was pointed at before — positions opened there are still live, M-HIGH-1) and `isEnabled`,
 * then classifies each distinct venue: an `AaveV3Venue` answering `PROVIDER()` with the Aave provider
 * in `@zyo/shared` is the pool the G1–G4 valuation already reads and is CROSS-CHECKED against it;
 * anything else is read through `ICollateralVenue` alone. Per account (`readAccount`) it calls
 * `healthFactor(account)`, `debt(account, USDC)` and, for a non-Aave venue, `collateral(account,
 * asset)` per routed asset, disabled ones too (Next up 48). `engine/venueValuation.ts` turns those words into a verdict, pricing
 * every non-Aave venue from the keeper's own Chainlink feeds so a venue can never vouch for itself.
 *
 * Morpho-shaped venues (Next up 118): a venue whose `MORPHO()` is the pinned Morpho Blue and whose `marketIdOf` names,
 * for every enabled asset, a market Morpho itself says is (USDC, that asset) gets `spec.morpho`. For an account the
 * venue says owes above dust, `readAccount(…, { markets: true })` then asks MORPHO `position(id, account)` per market,
 * so each collateral row says whether its own market owes (`marketOwes`). `MorphoBlueVenue.debt()` sums every market;
 * without this a stranger's donation into a debt-free market (Morpho takes any `onBehalf`, VERIFIED-BASE-FACTS
 * Addendum 36) was valued as if it backed the debt. Any doubt about the shape — a revert, another address, a market
 * that is not that collateral's — leaves `spec.morpho` null and the venue on the venue-wide rule.
 *
 * Cached across ticks, one thing only (Next up 142): a venue's PROVEN kind — `PROVIDER()` and `MORPHO()` are immutable
 * getters, so once a venue has proven what it is, a later failed read of them reuses that proof instead of failing
 * the venue's accounts closed. A venue never proven in this process still records the miss as a problem.
 *
 * What is NOT here: nothing else is cached across ticks (the registry can move an asset while the keeper
 * is up), nothing is defaulted (a failed read is recorded and the valuation fails closed), and the
 * startup probe (`probe`) is only FATAL for a venue that cannot be talked to at all — a venue that
 * answers the interface but is not Aave is a WARNING, because it is now read, not ignored.
 */

export type VenueKind = "aave" | "other";

export interface VenueAssetSpec {
  symbol: CollateralSymbol;
  asset: Address;
  decimals: number;
  /** "current": `venueOf(asset)` is this venue; "previous": it appears in `previousVenues(asset)`. */
  role: "current" | "previous";
  /**
   * `registry.isEnabled(asset)`. A disabled asset takes no new entries, but a position already there is still read,
   * valued and protected on a non-Aave venue (Next up 48, RT-20261124-17); its failed threshold read is not a venue
   * problem (it fails closed only for a holder who owes). A disabled asset routed to a venue whose `collateral()`
   * reverts for it (an AaveV3Venue over a non-reserve) makes that venue unreadable for every account: fails closed.
   */
  enabled: boolean;
  /** `ICollateralVenue.liquidationThresholdBps(asset)`, read this tick; null when the read failed. */
  liquidationThresholdBps: bigint | null;
}

export interface VenueSpec {
  venue: Address;
  kind: VenueKind;
  /** What `PROVIDER()` answered, or null when the venue has no such view (not an AaveV3Venue). */
  provider: Address | null;
  assets: VenueAssetSpec[];
  /** Per-tick reads of this venue that failed (`enabled()`, an LT). The valuation fails closed for accounts exposed there. */
  problems: string[];
  /**
   * Next up 118: set when this venue is proven Morpho-shaped this tick — the pinned Morpho Blue, and for each enabled
   * asset the market id Morpho itself says is (USDC, that asset). Null or absent: the venue-wide rule.
   */
  morpho?: MorphoMarkets | null;
  /** Why `morpho` is null for a non-Aave venue (for the startup warning), or null. */
  morphoNote?: string | null;
}

export interface MorphoMarkets {
  address: Address;
  /** The market of each ENABLED routed asset (the rows the valuation values). */
  marketIds: Partial<Record<CollateralSymbol, Hex>>;
  /** EVERY market the venue holds (`collaterals()`), each confirmed at Morpho: the markets its `debt()` sums. */
  markets: { asset: Address; id: Hex }[];
}

/**
 * Next up 118 (review of 963ddb1): the venue's `debt` is read again after the Morpho positions; if it moved by more
 * than this, a borrow or repay landed between the reads and the per-market split is not used this tick. Interest
 * alone moves it by ~3e-9 per 2-second block at the cbBTC market's recorded rate (VERIFIED-BASE-FACTS, 1.48e-9/s), far
 * inside 1 bps; a market repaid or opened in between moves it by that market's whole debt.
 */
export const MARKETS_DEBT_DRIFT_BPS = 1n;

export interface VenueContext {
  registry: Address;
  venues: VenueSpec[];
  /** Registry reads that failed this tick (`venueOf` / `previousVenues` / `isEnabled`), per asset. */
  unreadableAssets: { symbol: CollateralSymbol; reason: string }[];
}

export interface VenueCollateralRead {
  symbol: CollateralSymbol;
  asset: Address;
  decimals: number;
  /** `ICollateralVenue.collateral(account, asset)`, raw units. */
  amount: bigint;
  liquidationThresholdBps: bigint | null;
  /** Next up 118: Morpho's `position(id, account).borrowShares > 0` for this asset's market; absent when not read. */
  marketOwes?: boolean;
}

export interface VenueAccountRead {
  venue: Address;
  kind: VenueKind;
  /** `ICollateralVenue.healthFactor(account)` — WAD, `type(uint256).max` for no debt. */
  healthFactorWad: bigint;
  /** `ICollateralVenue.debt(account, USDC)` — raw USDC units. */
  debtUsdc: bigint;
  /** One row per asset this venue serves, disabled ones too (Next up 48; empty for the Aave venue: the pool snapshot carries it). */
  collateral: VenueCollateralRead[];
  /**
   * Next up 118: every row's `marketOwes` was read from Morpho this tick — set only when the venue is Morpho-shaped,
   * owes above dust, at least one market owes, every market that owes is one of the rows, and `debt` did not move
   * across the reads. Otherwise absent, and the venue is valued venue-wide (the rule before Next up 118).
   */
  marketsRead?: boolean;
  /** Why the per-market split was not used for this account this tick (for the log), when it was tried. */
  marketsNote?: string;
}

export interface VenueSnapshot {
  account: Address;
  venues: VenueAccountRead[];
  /** Venues where a per-account read failed. The valuation fails closed on any entry. */
  unreadable: { venue: Address; reason: string }[];
}

export interface VenueProblem {
  symbol: CollateralSymbol;
  asset: Address;
  venue: Address | null;
  reason: string;
}

/** A venue the registry names that this keeper cannot read through `ICollateralVenue` at all. */
export class UnsupportedVenueError extends Error {
  constructor(readonly problems: readonly VenueProblem[]) {
    super(
      "registry points an asset at a venue this keeper cannot read: " +
        problems.map((p) => `${p.symbol} → ${p.venue ?? "0x0"} (${p.reason})`).join("; ") +
        " — every account would be UNKNOWN on every tick, so refuse to start instead (audit wave 2, M-HIGH-2)"
    );
    this.name = "UnsupportedVenueError";
  }
}

export interface VenueProbe {
  registry: Address;
  /** Every venue that answers the interface, with the assets (and roles) it serves. */
  venues: VenueSpec[];
  /** The subset of `venues` that is NOT the AaveV3Venue over the pool the keeper's G1–G4 valuation reads. */
  otherVenues: VenueSpec[];
  /** Assets the registry does not know (`venueOf == 0`): nothing can be opened there. */
  unregistered: CollateralSymbol[];
}

export interface VenueReaderOptions {
  deadlineMs: number;
  /** Called after each completed RPC (feeds the progress watchdog). */
  onProgress?: () => void;
  /** The loan token every venue is asked `debt(account, …)` for. Defaults to Base mainnet USDC. */
  usdc?: Address;
  /** The Aave PoolAddressesProvider an "aave"-kind venue sits over. Defaults to Base mainnet's. */
  aaveProvider?: Address;
  /** The collateral assets by role — address and decimals for this chain. Defaults to Base mainnet's (slice 6). */
  assets?: Readonly<Record<CollateralSymbol, { address: Address; decimals: number }>>;
  /** The Morpho Blue a Morpho-shaped venue must name in `MORPHO()` (Next up 118). Defaults to Base mainnet's. */
  morphoBlue?: Address;
}

function errMsg(e: unknown): string {
  return e instanceof Error ? `${e.name}: ${e.message.split("\n")[0]}` : String(e);
}

const ZERO = "0x0000000000000000000000000000000000000000";

export function isZero(a: string | null | undefined): boolean {
  return !a || a.toLowerCase() === ZERO;
}

export class VenueReader {
  private registryAddress: Address | null = null;
  /** Next up 142: each venue's kind as last PROVEN (by address, lowercase): immutable getters, so a proof stands. */
  private readonly provenKind = new Map<string, { kind: VenueKind; provider: Address | null; morpho: Address | null }>();
  readonly usdc: Address;
  readonly aaveProvider: Address;
  readonly assets: Readonly<Record<CollateralSymbol, { address: Address; decimals: number }>>;
  readonly morphoBlue: Address;

  constructor(
    private readonly client: PublicClient,
    readonly router: Address,
    private readonly opts: VenueReaderOptions
  ) {
    this.usdc = opts.usdc ?? (BASE_TOKENS.USDC.address as Address);
    this.aaveProvider = opts.aaveProvider ?? (AAVE_V3.poolAddressesProvider as Address);
    this.morphoBlue = opts.morphoBlue ?? (MORPHO_BLUE.address as Address);
    this.assets =
      opts.assets ??
      (Object.fromEntries(COLLATERAL_SYMBOLS.map((s) => [s, { address: COLLATERAL_ASSETS[s].address as Address, decimals: COLLATERAL_ASSETS[s].decimals }])) as Record<
        CollateralSymbol,
        { address: Address; decimals: number }
      >);
  }

  private async call<T>(label: string, signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
    const v = await withDeadline(label, this.opts.deadlineMs, signal, work);
    this.opts.onProgress?.();
    return v;
  }

  /** `router.REGISTRY()` — immutable on the router, so read once. */
  async registry(signal?: AbortSignal): Promise<Address> {
    if (this.registryAddress) return this.registryAddress;
    const r = (await this.call("router.REGISTRY", signal, () =>
      this.client.readContract({ address: this.router, abi: strategyRouterAbi, functionName: "REGISTRY" })
    )) as Address;
    if (isZero(r)) throw new Error("router.REGISTRY() is the zero address");
    this.registryAddress = r;
    return r;
  }

  /**
   * Per-tick venue context: which venues the registry names for each asset (current + previous),
   * whether the asset is enabled, and each venue's kind and live liquidation thresholds.
   */
  async readContext(signal?: AbortSignal): Promise<VenueContext> {
    const registry = await this.registry(signal);
    const unreadableAssets: VenueContext["unreadableAssets"] = [];
    const byVenue = new Map<string, VenueSpec>();

    const perAsset = await Promise.all(
      COLLATERAL_SYMBOLS.map(async (symbol) => {
        const asset = this.assets[symbol].address;
        try {
          const [current, previous, enabled] = await Promise.all([
            this.call(`registry.venueOf(${symbol})`, signal, () =>
              this.client.readContract({ address: registry, abi: collateralRegistryAbi, functionName: "venueOf", args: [asset] })
            ) as Promise<Address>,
            this.call(`registry.previousVenues(${symbol})`, signal, () =>
              this.client.readContract({ address: registry, abi: collateralRegistryAbi, functionName: "previousVenues", args: [asset] })
            ) as Promise<readonly Address[]>,
            this.call(`registry.isEnabled(${symbol})`, signal, () =>
              this.client.readContract({ address: registry, abi: collateralRegistryAbi, functionName: "isEnabled", args: [asset] })
            ) as Promise<boolean>,
          ]);
          return { symbol, asset, current, previous: [...previous], enabled };
        } catch (e) {
          unreadableAssets.push({ symbol, reason: errMsg(e) });
          return null;
        }
      })
    );

    for (const row of perAsset) {
      if (!row || isZero(row.current)) continue; // not registered: nothing can be opened there
      const spec = this.assets[row.symbol];
      const add = (venue: Address, role: "current" | "previous") => {
        const key = venue.toLowerCase();
        const v = byVenue.get(key) ?? { venue, kind: "other", provider: null, assets: [], problems: [], morpho: null, morphoNote: null };
        if (!v.assets.some((a) => a.asset.toLowerCase() === row.asset.toLowerCase())) {
          v.assets.push({ symbol: row.symbol, asset: row.asset, decimals: spec.decimals, role, enabled: row.enabled, liquidationThresholdBps: null });
        }
        byVenue.set(key, v);
      };
      add(row.current, "current");
      for (const p of row.previous) if (!isZero(p) && p.toLowerCase() !== row.current.toLowerCase()) add(p, "previous");
    }

    await Promise.all(
      [...byVenue.values()].map(async (v) => {
        // Kind: an AaveV3Venue over the provider in @zyo/shared is the pool the G1–G4 valuation reads. "other" is
        // PROVEN, never inferred from a failed read (Next up 142, the keeper's half of RT-20261124-25): `PROVIDER()`
        // names another provider, or `MORPHO()` answers (only a Morpho venue has it). Neither answering is a venue
        // problem — the Aave venue's PROVIDER() missing its deadline once must not route the pool into the "other"
        // valuation for the tick. An account with nothing there is untouched; one exposed there fails closed (V1).
        let morphoAnswer: Address | undefined;
        let morphoUnread = false;
        const vkey = v.venue.toLowerCase();
        try {
          const provider = (await this.call(`venue.PROVIDER(${v.venue})`, signal, () =>
            this.client.readContract({ address: v.venue, abi: aaveVenueAbi, functionName: "PROVIDER" })
          )) as Address;
          v.provider = provider;
          v.kind = provider.toLowerCase() === this.aaveProvider.toLowerCase() ? "aave" : "other";
          this.provenKind.set(vkey, { kind: v.kind, provider, morpho: null });
        } catch (providerErr) {
          if (providerErr instanceof AbortedError || signal?.aborted) throw providerErr;
          v.provider = null;
          v.kind = "other";
          try {
            morphoAnswer = (await this.call(`venue.MORPHO(${v.venue})`, signal, () =>
              this.client.readContract({ address: v.venue, abi: morphoVenueViewsAbi, functionName: "MORPHO" })
            )) as Address;
            this.provenKind.set(vkey, { kind: "other", provider: null, morpho: morphoAnswer });
          } catch (morphoErr) {
            if (morphoErr instanceof AbortedError || signal?.aborted) throw morphoErr;
            const proven = this.provenKind.get(vkey);
            if (proven) {
              // Proven earlier in this process; the getters are immutable, so the proof stands (a flaky read, not a change).
              v.kind = proven.kind;
              v.provider = proven.provider;
              if (proven.morpho) morphoAnswer = proven.morpho;
              else morphoUnread = proven.kind === "other";
            } else {
              morphoUnread = true;
              v.problems.push(`neither PROVIDER() nor MORPHO() answered — which lender this venue uses is unknown this tick (${errMsg(providerErr)})`);
            }
          }
        }
        try {
          const enabled = (await this.call(`venue.enabled(${v.venue})`, signal, () =>
            this.client.readContract({ address: v.venue, abi: collateralVenueAbi, functionName: "enabled" })
          )) as boolean;
          if (!enabled) v.problems.push("venue.enabled() is false");
        } catch (e) {
          v.problems.push(`venue.enabled(): ${errMsg(e)}`);
        }
        // Every routed asset, disabled ones too (RT-20261124-17): `setEnabled(asset, false)` closes entries, not the
        // positions already there, which the venue still answers for. A DISABLED asset's failed read is not a venue
        // problem (a venue that never listed it may revert): its threshold stays null, and the valuation fails closed
        // on that only for an account that holds the asset there and owes.
        await Promise.all(
          // The Aave venue's thresholds come from the pool snapshot; its disabled assets need no read here.
          v.assets.filter((a) => a.enabled || v.kind === "other").map(async (a) => {
            try {
              a.liquidationThresholdBps = (await this.call(`venue.liquidationThresholdBps(${a.symbol})`, signal, () =>
                this.client.readContract({ address: v.venue, abi: collateralVenueAbi, functionName: "liquidationThresholdBps", args: [a.asset] })
              )) as bigint;
            } catch (e) {
              if (a.enabled) v.problems.push(`liquidationThresholdBps(${a.symbol}): ${errMsg(e)}`);
            }
          })
        );
        if (v.kind === "other") {
          // MORPHO() already failed this tick: not read again (a second answer could contradict the problem above).
          const shape = morphoUnread && !morphoAnswer ? { morpho: null, note: "MORPHO() unread this tick" } : await this.morphoShape(v, signal, morphoAnswer);
          v.morpho = shape.morpho;
          v.morphoNote = shape.note;
        }
      })
    );

    const venues = [...byVenue.values()].sort((a, b) => a.venue.toLowerCase().localeCompare(b.venue.toLowerCase()));
    return { registry, venues, unreadableAssets };
  }

  /**
   * Next up 118: is this venue Morpho-shaped? `MORPHO()` must be the pinned Morpho Blue; `collaterals()` must list
   * every enabled routed asset; and for EVERY listed collateral `marketIdOf` must name a market whose params AT MORPHO
   * are (USDC, that collateral) — Morpho's word, not the venue's. Anything else, including a failed read, is `null`
   * with a note: the venue stays on the venue-wide rule every venue was valued by before Next up 118.
   */
  private async morphoShape(v: VenueSpec, signal?: AbortSignal, morphoAnswer?: Address): Promise<{ morpho: MorphoMarkets | null; note: string | null }> {
    try {
      // Next up 142: the kind check may already have read it this tick.
      const m =
        morphoAnswer ??
        ((await this.call(`venue.MORPHO(${v.venue})`, signal, () =>
          this.client.readContract({ address: v.venue, abi: morphoVenueViewsAbi, functionName: "MORPHO" })
        )) as Address);
      if (m.toLowerCase() !== this.morphoBlue.toLowerCase()) return { morpho: null, note: `MORPHO() is ${m}, not the pinned Morpho Blue ${this.morphoBlue}` };
      const listed = (await this.call(`venue.collaterals(${v.venue})`, signal, () =>
        this.client.readContract({ address: v.venue, abi: morphoVenueViewsAbi, functionName: "collaterals" })
      )) as readonly Address[];
      const enabled = v.assets.filter((x) => x.enabled);
      const missing = enabled.filter((a) => !listed.some((c) => c.toLowerCase() === a.asset.toLowerCase()));
      if (missing.length) return { morpho: null, note: `collaterals() does not list ${missing.map((a) => a.symbol).join(", ")}` };
      const checked = await Promise.all(
        listed.map(async (asset) => {
          const id = (await this.call(`venue.marketIdOf(${v.venue},${asset})`, signal, () =>
            this.client.readContract({ address: v.venue, abi: morphoVenueViewsAbi, functionName: "marketIdOf", args: [asset] })
          )) as Hex;
          if (/^0x0*$/.test(id)) return { asset, id, bad: `marketIdOf(${asset}) is the zero id` };
          const [loanToken, collateralToken] = (await this.call(`morpho.idToMarketParams(${asset})`, signal, () =>
            this.client.readContract({ address: this.morphoBlue, abi: morphoBlueAbi, functionName: "idToMarketParams", args: [id] })
          )) as readonly [Address, Address, Address, Address, bigint];
          const ok = loanToken.toLowerCase() === this.usdc.toLowerCase() && collateralToken.toLowerCase() === asset.toLowerCase();
          return { asset, id, bad: ok ? null : `marketIdOf(${asset}) is ${id}, which Morpho says is (${loanToken}, ${collateralToken}), not (USDC, ${asset})` };
        })
      );
      const bad = checked.find((c) => c.bad);
      if (bad) return { morpho: null, note: bad.bad };
      const marketIds: Partial<Record<CollateralSymbol, Hex>> = {};
      for (const a of enabled) marketIds[a.symbol] = checked.find((c) => c.asset.toLowerCase() === a.asset.toLowerCase())!.id;
      return { morpho: { address: m, marketIds, markets: checked.map(({ asset, id }) => ({ asset, id })) }, note: null };
    } catch (e) {
      return { morpho: null, note: `not Morpho-shaped: ${errMsg(e)}` };
    }
  }

  /**
   * Snapshot one account across every venue in the context. A venue whose `healthFactor` or
   * `debt` (or, for a non-Aave venue, a `collateral`) read failed lands in `unreadable`, never in
   * `venues` with a default. With `markets: true` (the valuation's call only — the dispatcher's books and confirm keep
   * these reads as they were), a Morpho-shaped venue that owes above dust also answers, from MORPHO, which of its
   * markets owe (Next up 118).
   */
  async readAccount(account: Address, ctx: VenueContext, signal?: AbortSignal, opts: { markets?: boolean } = {}): Promise<VenueSnapshot> {
    const venues: VenueAccountRead[] = [];
    const unreadable: VenueSnapshot["unreadable"] = [];
    await Promise.all(
      ctx.venues.map(async (v) => {
        try {
          const [healthFactorWad, debtUsdc] = await Promise.all([
            this.call(`venue.healthFactor(${v.venue},${account})`, signal, () =>
              this.client.readContract({ address: v.venue, abi: collateralVenueAbi, functionName: "healthFactor", args: [account] })
            ) as Promise<bigint>,
            this.call(`venue.debt(${v.venue},${account})`, signal, () =>
              this.client.readContract({ address: v.venue, abi: collateralVenueAbi, functionName: "debt", args: [account, this.usdc] })
            ) as Promise<bigint>,
          ]);
          const collateral: VenueCollateralRead[] = [];
          if (v.kind === "other") {
            // Disabled assets too (RT-20261124-17): a live loan against one is still read, valued and protected. A
            // DISABLED asset's read that fails leaves its row out — exactly as before Next up 48, when it was never
            // read — instead of making the whole venue unreadable (review of b3e0955: cbZEC registered disabled at the
            // real AaveV3Venue reverts there; since Next up 142 a flaky PROVIDER() read no longer makes that venue
            // "other", but a venue that is "other" may still not list a disabled asset). A holder who owes
            // is then valued without it (a worse health factor, never a better one) or, with nothing else, V4 "debt
            // with zero collateral" — fails closed. An ENABLED asset's failure still makes the venue unreadable.
            await Promise.all(
              v.assets.map(async (a) => {
                let amount: bigint;
                try {
                  amount = (await this.call(`venue.collateral(${v.venue},${a.symbol},${account})`, signal, () =>
                    this.client.readContract({ address: v.venue, abi: collateralVenueAbi, functionName: "collateral", args: [account, a.asset] })
                  )) as bigint;
                } catch (e) {
                  if (a.enabled) throw e;
                  return;
                }
                collateral.push({ symbol: a.symbol, asset: a.asset, decimals: a.decimals, amount, liquidationThresholdBps: a.liquidationThresholdBps });
              })
            );
            collateral.sort((a, b) => a.symbol.localeCompare(b.symbol));
          }
          // Next up 118: only an account the venue says owes above dust pays for these reads; item 111 decides the rest.
          let marketsRead = false;
          let marketsNote: string | undefined;
          const morpho = v.morpho;
          if (opts.markets && v.kind === "other" && morpho && debtUsdc > 0n && !isLoanDust(debtUsdc)) {
            // Every market the venue holds, not only the rows: debt in a market the keeper does not value (one the
            // registry routes elsewhere) must keep the venue on the venue-wide rule (review of 963ddb1). A disabled
            // asset's market is a row since Next up 48.
            const owes = await Promise.all(
              morpho.markets.map(async (mk) => {
                const [, borrowShares] = (await this.call(`morpho.position(${mk.asset},${account})`, signal, () =>
                  this.client.readContract({ address: morpho.address, abi: morphoBlueAbi, functionName: "position", args: [mk.id, account] })
                )) as readonly [bigint, bigint, bigint];
                return { asset: mk.asset.toLowerCase(), owes: borrowShares > 0n };
              })
            );
            const debtAgain = (await this.call(`venue.debt(${v.venue},${account})#2`, signal, () =>
              this.client.readContract({ address: v.venue, abi: collateralVenueAbi, functionName: "debt", args: [account, this.usdc] })
            )) as bigint;
            const drift = debtAgain > debtUsdc ? debtAgain - debtUsdc : debtUsdc - debtAgain;
            const rows = new Set(collateral.map((r) => r.asset.toLowerCase()));
            const owing = owes.filter((o) => o.owes);
            if (drift * 10_000n > debtUsdc * MARKETS_DEBT_DRIFT_BPS) marketsNote = `debt moved ${debtUsdc} → ${debtAgain} across the reads`;
            else if (owing.length === 0) marketsNote = "Morpho shows borrow shares in no market of this venue";
            else if (owing.some((o) => !rows.has(o.asset))) marketsNote = `debt in a market the keeper does not value (${owing.filter((o) => !rows.has(o.asset)).map((o) => o.asset).join(", ")})`;
            else {
              for (const row of collateral) row.marketOwes = owes.find((o) => o.asset === row.asset.toLowerCase())?.owes ?? true;
              marketsRead = true;
            }
          }
          venues.push({
            venue: v.venue,
            kind: v.kind,
            healthFactorWad,
            debtUsdc,
            collateral,
            ...(marketsRead ? { marketsRead } : {}),
            ...(marketsNote ? { marketsNote } : {}),
          });
        } catch (e) {
          unreadable.push({ venue: v.venue, reason: errMsg(e) });
        }
      })
    );
    venues.sort((a, b) => a.venue.toLowerCase().localeCompare(b.venue.toLowerCase()));
    return { account, venues, unreadable };
  }

  /**
   * Startup probe. FATAL (`UnsupportedVenueError`) only for a venue the reader cannot talk to —
   * one that does not answer `enabled()` or a live threshold for an enabled asset, or a registry
   * whose pointers cannot be read — because every account would then be UNKNOWN on every tick.
   * A venue that answers but is not the Aave venue is returned in `otherVenues` for the caller
   * to WARN about: it is read through `ICollateralVenue` with the feed cross-check, not ignored.
   */
  async probe(signal?: AbortSignal): Promise<VenueProbe> {
    const ctx = await this.readContext(signal);
    const problems: VenueProblem[] = [];
    for (const u of ctx.unreadableAssets) {
      problems.push({ symbol: u.symbol, asset: this.assets[u.symbol].address, venue: null, reason: `registry unreadable: ${u.reason}` });
    }
    for (const v of ctx.venues) {
      const enabledAssets = v.assets.filter((a) => a.enabled);
      const ltMissing = enabledAssets.filter((a) => a.liquidationThresholdBps === null || a.liquidationThresholdBps === 0n);
      if (v.problems.length || ltMissing.length) {
        for (const a of v.assets) {
          const why = [
            ...v.problems,
            ...ltMissing.filter((m) => m.symbol === a.symbol).map((m) => (m.liquidationThresholdBps === 0n ? `liquidationThresholdBps(${m.symbol}) is 0: the venue does not know this asset` : "")),
          ].filter(Boolean);
          if (why.length) problems.push({ symbol: a.symbol, asset: a.asset, venue: v.venue, reason: why.join("; ") });
        }
      }
    }
    if (problems.length) throw new UnsupportedVenueError(problems);
    const known = new Set(ctx.venues.flatMap((v) => v.assets.map((a) => a.symbol)));
    return {
      registry: ctx.registry,
      venues: ctx.venues,
      otherVenues: ctx.venues.filter((v) => v.kind === "other"),
      unregistered: COLLATERAL_SYMBOLS.filter((s) => !known.has(s)),
    };
  }
}
