import { toFunctionSelector, type AbiEvent } from "viem";

/**
 * OilskinAccount / OilskinAccountFactory ABI fragments the keeper uses.
 *
 * Transcribed from contracts/src/account/*.sol and interfaces/IOilskinAccount.sol.
 * `scripts/verify-abi.mjs` diffs every selector, event topic and argument
 * layout below against contracts/out/*.json and fails the suite on drift
 * (AUDIT-FINDINGS Part 4: "the ABI seam broke twice").
 */

/**
 * `Call` — the 4-tuple the account executes. `callback` is the PERIPHERAL
 * OPT-IN (contracts fix round 1, D3): false = the target gets no rights over
 * the account. On the KEEPER path the flag on the call is ignored — the
 * account reads `Permission.allowCallback` from the grant — so the keeper
 * sends `callback: false` and the grant must carry `allowCallback: true`.
 */
export const callStruct = {
  type: "tuple",
  components: [
    { name: "target", type: "address" },
    { name: "value", type: "uint256" },
    { name: "data", type: "bytes" },
    { name: "callback", type: "bool" },
  ],
} as const;

export const accountCreatedEvent = {
  type: "event",
  name: "AccountCreated",
  inputs: [
    { name: "owner", type: "address", indexed: true },
    { name: "account", type: "address", indexed: true },
  ],
} as const satisfies AbiEvent;

export const oilskinAccountFactoryAbi = [
  accountCreatedEvent,
  {
    type: "function",
    name: "accountOf",
    stateMutability: "view",
    inputs: [{ name: "owner", type: "address" }],
    outputs: [{ name: "", type: "address" }],
  },
  {
    type: "function",
    name: "isDeployed",
    stateMutability: "view",
    inputs: [{ name: "owner", type: "address" }],
    outputs: [{ name: "", type: "bool" }],
  },
] as const;

export const oilskinAccountAbi = [
  {
    type: "function",
    name: "owner",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address" }],
  },
  {
    type: "function",
    name: "execAsKeeper",
    stateMutability: "nonpayable",
    inputs: [{ name: "calls", ...callStruct, type: "tuple[]" }],
    outputs: [{ name: "results", type: "bytes[]" }],
  },
  {
    type: "function",
    name: "grantEpoch",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "grantOf",
    stateMutability: "view",
    inputs: [
      { name: "keeper", type: "address" },
      { name: "target", type: "address" },
      { name: "selector", type: "bytes4" },
    ],
    outputs: [
      { name: "active", type: "bool" },
      { name: "maxValuePerPeriod", type: "uint256" },
      { name: "valueSpent", type: "uint256" },
      { name: "period", type: "uint40" },
      { name: "expiry", type: "uint40" },
      { name: "periodStart", type: "uint40" },
      { name: "allowCallback", type: "bool" },
    ],
  },
  {
    type: "function",
    name: "tokenBudgetOf",
    stateMutability: "view",
    inputs: [
      { name: "keeper", type: "address" },
      { name: "target", type: "address" },
      { name: "selector", type: "bytes4" },
      { name: "token", type: "address" },
    ],
    outputs: [
      { name: "amountPerPeriod", type: "uint256" },
      { name: "spent", type: "uint256" },
    ],
  },
  {
    type: "function",
    name: "grantTokens",
    stateMutability: "view",
    inputs: [
      { name: "keeper", type: "address" },
      { name: "target", type: "address" },
      { name: "selector", type: "bytes4" },
    ],
    outputs: [{ name: "tokens", type: "address[]" }],
  },
  // Errors the keeper classifies (all declared on OilskinAccount).
  { type: "error", name: "NotGranted", inputs: [{ name: "keeper", type: "address" }, { name: "target", type: "address" }, { name: "selector", type: "bytes4" }] },
  { type: "error", name: "ValueBudgetExceeded", inputs: [{ name: "wanted", type: "uint256" }, { name: "remaining", type: "uint256" }] },
  { type: "error", name: "TokenNotBudgeted", inputs: [{ name: "token", type: "address" }] },
  { type: "error", name: "TokenBudgetExceeded", inputs: [{ name: "token", type: "address" }, { name: "wanted", type: "uint256" }, { name: "remaining", type: "uint256" }] },
  { type: "error", name: "Reentrancy", inputs: [] },
  // Raised INSIDE the router's frame when the grant's `allowCallback` is false:
  // a mis-issued grant, not a market condition. Classified separately.
  { type: "error", name: "NotActivePeripheral", inputs: [] },
  { type: "error", name: "CallbackNotPermitted", inputs: [] },
  { type: "error", name: "UnbudgetableSelector", inputs: [{ name: "target", type: "address" }, { name: "selector", type: "bytes4" }] },
] as const;

/** Selectors the keeper hard-codes (grant checks). Pinned by verify-abi. */
export const KEEPER_SELECTORS = {
  "OilskinAccount.execAsKeeper": toFunctionSelector("execAsKeeper((address,uint256,bytes,bool)[])"),
} as const;

// ---------------------------------------------------------------------------
// StrategyRouter / SnuggleLpVenue — the two targets the keeper's grants name.
// Transcribed from contracts/out (StrategyRouter.json, SnuggleLpVenue.json).
// ---------------------------------------------------------------------------

export const priceBandStruct = {
  type: "tuple",
  components: [
    { name: "minSqrtPriceX96", type: "uint160" },
    { name: "maxSqrtPriceX96", type: "uint160" },
  ],
} as const;

/**
 * The swap quote the router hands the adapter for the non-USDC LP leg.
 * The adapter enforces `amountIn × quotedOut / quotedIn × (10000 − maxSlippageBps) / 10000`
 * on the amount ACTUALLY swapped, so the quote is a RATE, not an absolute floor —
 * a leg that comes back larger or smaller than quoted is protected in proportion.
 * `swapMinOut: 1` is not expressible any more, and that is the point.
 */
export const swapQuoteStruct = {
  type: "tuple",
  components: [
    { name: "quotedIn", type: "uint256" },
    { name: "quotedOut", type: "uint256" },
    { name: "maxSlippageBps", type: "uint16" },
    { name: "routeData", type: "bytes" },
  ],
} as const;

export const strategyRouterAbi = [
  // Next up 70: which book an LP id belongs to (`openLpOnly`'s cross-chain loop, or a Base leveraged position).
  {
    type: "function",
    name: "lpOnlyId",
    stateMutability: "view",
    inputs: [
      { name: "account", type: "address" },
      { name: "id", type: "uint256" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
  {
    type: "function",
    name: "unwind",
    stateMutability: "nonpayable",
    inputs: [
      {
        name: "p",
        type: "tuple",
        components: [
          { name: "collateralAsset", type: "address" },
          { name: "positionIds", type: "uint256[]" },
          { name: "band", ...priceBandStruct },
          { name: "swap", ...swapQuoteStruct },
          { name: "repayAmount", type: "uint256" },
          { name: "withdrawAmount", type: "uint256" },
          { name: "deadline", type: "uint256" },
        ],
      },
    ],
    outputs: [
      { name: "usdcFromLp", type: "uint256" },
      { name: "repaid", type: "uint256" },
      { name: "withdrawn", type: "uint256" },
      { name: "healthFactor", type: "uint256" },
    ],
  },
  { type: "function", name: "USDC", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "address" }] },
  /**
   * The cross-chain mirror (BUILD-PLAN D6 / A5.1, 2026-09-13): close ids, swap the non-USDC leg and burn
   * USDC through Circle's CCTP V2 to the account's RECORDED Solana recipient — the keeper's rung action for a
   * position whose debt lives on Solana. `burnAmount = max` burns everything the close produced plus the
   * idle balance; `maxFee` bounds Circle's fee at delivery; 1000 = Fast Transfer.
   */
  {
    type: "function",
    name: "closeLpAndBurn",
    stateMutability: "nonpayable",
    inputs: [
      {
        name: "p",
        type: "tuple",
        components: [
          { name: "positionIds", type: "uint256[]" },
          { name: "band", ...priceBandStruct },
          { name: "swap", ...swapQuoteStruct },
          { name: "burnAmount", type: "uint256" },
          { name: "maxFee", type: "uint256" },
          { name: "minFinalityThreshold", type: "uint32" },
          { name: "deadline", type: "uint256" },
        ],
      },
    ],
    outputs: [
      { name: "usdcFromLp", type: "uint256" },
      { name: "burned", type: "uint256" },
    ],
  },
  /**
   * Next up 150: the owner's allow flag for the keeper on a collateral (set with the list hash, cleared by a revoke).
   * true + KeeperAssetNotAllowed = the list changed since the allow; false = never allowed, or revoked.
   */
  { type: "function", name: "keeperAssetAllowed", stateMutability: "view", inputs: [{ name: "account", type: "address" }, { name: "asset", type: "address" }], outputs: [{ name: "", type: "bool" }] },
  /** The account's USDC token account on Solana as CCTP's mintRecipient (bytes32); zero = none recorded. */
  { type: "function", name: "solanaRecipient", stateMutability: "view", inputs: [{ name: "account", type: "address" }], outputs: [{ name: "recipient", type: "bytes32" }] },
  /** Circle's TokenMessengerV2 on this chain; the zero address = the loop is off on this deployment. */
  { type: "function", name: "CCTP_MESSENGER", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "address" }] },
  {
    type: "event",
    name: "BurnedToSolana",
    inputs: [
      { name: "account", type: "address", indexed: true },
      { name: "amount", type: "uint256", indexed: false },
      { name: "recipient", type: "bytes32", indexed: true },
      { name: "maxFee", type: "uint256", indexed: false },
      { name: "minFinalityThreshold", type: "uint32", indexed: false },
      { name: "closed", type: "uint256", indexed: false },
      { name: "failedCount", type: "uint256", indexed: false },
      { name: "usdcFromLp", type: "uint256", indexed: false },
    ],
  },
  { type: "error", name: "ZeroAmount", inputs: [] },
  { type: "error", name: "UsdcShort", inputs: [{ name: "asked", type: "uint256" }, { name: "held", type: "uint256" }] },
  { type: "error", name: "CrossChainDisabled", inputs: [] },
  { type: "error", name: "NoSolanaRecipient", inputs: [{ name: "account", type: "address" }] },
  { type: "error", name: "MaxFeeNotBelowAmount", inputs: [{ name: "maxFee", type: "uint256" }, { name: "amount", type: "uint256" }] },
  /**
   * The entry health factor recorded at the account's last open (WAD; 0 = none recorded). The
   * keeper derives the account's ladder from it with shared `ladderFor` (BUILD-PLAN-2026-09-12
   * D7, step A4); an account without a record runs the registry floor's ladder, and says so.
   */
  { type: "function", name: "entryHfWad", stateMutability: "view", inputs: [{ name: "account", type: "address" }], outputs: [{ name: "healthFactorWad", type: "uint256" }] },
  { type: "function", name: "keeperGateThresholdWad", stateMutability: "view", inputs: [{ name: "account", type: "address" }], outputs: [{ name: "", type: "uint256" }] },
  {
    type: "event",
    name: "EntryHfRecorded",
    inputs: [
      { name: "account", type: "address", indexed: true },
      { name: "healthFactorWad", type: "uint256", indexed: false },
    ],
  },
  { type: "function", name: "LP_VENUE", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "address" }] },
  { type: "function", name: "SWAP", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "address" }] },
  // The direct Slipstream venue over the cbZEC/USDC pool and its pool-direct adapter (2026-09-11);
  // zero on a deployment without them. The keeper reads BOTH venues' `positionsOf`; the router
  // resolves an unwind's ids to the venue that says the account owns them (`ownedPool`).
  { type: "function", name: "LP_VENUE_DIRECT", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "address" }] },
  { type: "function", name: "SWAP_DIRECT", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "address" }] },
  { type: "function", name: "REGISTRY", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "address" }] },
  /**
   * What an unwind actually did. `confirm` reads it from the receipt: a repay
   * rung whose transaction succeeded with `repaid == 0` is NOT confirmed — that
   * is exactly how a venue switch stranded positions while the keeper reported
   * success (audit wave 2, M-HIGH-1).
   */
  {
    type: "event",
    name: "LeveragedLpUnwound",
    inputs: [
      { name: "account", type: "address", indexed: true },
      { name: "collateralAsset", type: "address", indexed: true },
      { name: "closedCount", type: "uint256", indexed: false },
      { name: "failedCount", type: "uint256", indexed: false },
      { name: "usdcFromLp", type: "uint256", indexed: false },
      { name: "repaid", type: "uint256", indexed: false },
      { name: "withdrawn", type: "uint256", indexed: false },
      { name: "healthFactor", type: "uint256", indexed: false },
    ],
  },
  /**
   * WHICH book the repay reached: one per venue `unwind` repaid, worst health
   * factor first. `confirm` refuses a receipt that leaves a venue the account
   * still owes without one of these — `LeveragedLpUnwound.repaid` is a total
   * and cannot say where it went (RISKS §8 residual (a), closed 2026-09-09).
   */
  {
    type: "event",
    name: "VenueRepaid",
    inputs: [
      { name: "account", type: "address", indexed: true },
      { name: "venue", type: "address", indexed: true },
      { name: "repaid", type: "uint256", indexed: false },
    ],
  },
  /**
   * WHICH venue the withdraw leg reached: one per venue holding the account's collateral, current
   * pointer first (RISKS §8 "two-book Close", option (1), 2026-09-11). The keeper never sets a
   * withdraw, so its receipts carry none of these; `summarizeUnwinds` reads them for completeness
   * and the dashboard's activity shows them.
   */
  {
    type: "event",
    name: "VenueWithdrawn",
    inputs: [
      { name: "account", type: "address", indexed: true },
      { name: "venue", type: "address", indexed: true },
      { name: "withdrawn", type: "uint256", indexed: false },
    ],
  },
  /**
   * A non-USDC leg the LP close paid out that the caller's quote could not price (the adapter's
   * floor for it is zero): left in the account, not swapped (NI-HIGH-1, 2026-09-12 — before, such a
   * leg reverted the whole unwind as `ZeroQuote`, the keeper's included). `summarizeUnwinds` reads
   * them so a CONFIRMED repay can say what it left behind; a kept leg changes no repay figure.
   */
  {
    type: "event",
    name: "DustLegKept",
    inputs: [
      { name: "account", type: "address", indexed: true },
      { name: "token", type: "address", indexed: true },
      { name: "amount", type: "uint256", indexed: false },
    ],
  },
  {
    type: "event",
    name: "KeeperLegKept",
    inputs: [
      { name: "account", type: "address", indexed: true },
      { name: "token", type: "address", indexed: true },
      { name: "amount", type: "uint256", indexed: false },
      { name: "reason", type: "bytes4", indexed: false },
    ],
  },
  { type: "error", name: "Expired", inputs: [{ name: "deadline", type: "uint256" }] },
  { type: "error", name: "ExitHfTooLow", inputs: [{ name: "healthFactor", type: "uint256" }, { name: "floor", type: "uint256" }] },
  { type: "error", name: "UnknownPool", inputs: [{ name: "poolId", type: "bytes32" }] },
  { type: "error", name: "CollateralShort", inputs: [{ name: "asked", type: "uint256" }, { name: "withdrawn", type: "uint256" }] },
  // W3-LOW-1: an id both LP venues claim for the account is refused, never routed to the engine's by default.
  { type: "error", name: "AmbiguousPositionId", inputs: [{ name: "positionId", type: "uint256" }] },
  { type: "error", name: "AssetNotRegistered", inputs: [{ name: "asset", type: "address" }] },
  { type: "error", name: "VenueDisabled", inputs: [{ name: "venue", type: "address" }] },
  // The DELTA form. `RouterHoldsBalance` (an absolute zero-balance assertion, and a
  // permanent denial of service for one base unit of anybody's USDC) is gone.
  { type: "error", name: "RouterBalanceChanged", inputs: [{ name: "token", type: "address" }, { name: "balanceBefore", type: "uint256" }, { name: "balanceAfter", type: "uint256" }] },
  // The swap quote must imply a pool price inside the close's own band (audit wave 2, G-MED-1).
  // The keeper builds both from the same live price, so this is a bug signal, never a market one.
  { type: "error", name: "QuoteOutsideBand", inputs: [{ name: "impliedSqrtPriceX96", type: "uint256" }, { name: "minSqrtPriceX96", type: "uint160" }, { name: "maxSqrtPriceX96", type: "uint160" }] },
  // The owner has not allowed the keeper's unwind to name this collateral asset (AUDIT-2026-11-22, keeper asset binding).
  { type: "error", name: "KeeperAssetNotAllowed", inputs: [{ name: "account", type: "address" }, { name: "asset", type: "address" }] },
  // RT-20261124-6: on the keeper path a leg is sold only in the LP pool itself (its tokens, its spacing), at a quote
  // within KEEPER_QUOTE_MAX_SKEW_BPS of its live price, with at most KEEPER_MAX_SLIPPAGE_BPS of slippage; and a pool
  // with no USDC leg cannot be closed by a keeper at all.
  { type: "error", name: "PoolWithoutUsdc", inputs: [{ name: "poolId", type: "bytes32" }] },
  { type: "error", name: "RouteNotLpPool", inputs: [{ name: "pool", type: "address" }, { name: "given", type: "int24" }, { name: "expected", type: "int24" }] },
  { type: "error", name: "KeeperAccountHealthy", inputs: [{ name: "account", type: "address" }, { name: "healthFactorWad", type: "uint256" }, { name: "thresholdWad", type: "uint256" }] },
  { type: "error", name: "KeeperBurnWithBaseDebt", inputs: [{ name: "account", type: "address" }, { name: "venue", type: "address" }, { name: "owed", type: "uint256" }] },
  { type: "error", name: "KeeperQuoteOffSpot", inputs: [{ name: "impliedPriceX96", type: "uint256" }, { name: "spotPriceX96", type: "uint256" }, { name: "maxSkewBps", type: "uint256" }] },
  { type: "error", name: "KeeperSlippageAboveCap", inputs: [{ name: "given", type: "uint16" }, { name: "cap", type: "uint16" }] },
] as const;

export const lpVenueAbi = [
  {
    type: "function",
    name: "closeMany",
    stateMutability: "nonpayable",
    inputs: [
      { name: "positionIds", type: "uint256[]" },
      { name: "band", ...priceBandStruct },
    ],
    outputs: [
      { name: "out0", type: "uint256" },
      { name: "out1", type: "uint256" },
      { name: "rewards", type: "uint256" },
      { name: "failed", type: "uint256[]" },
    ],
  },
  {
    type: "function",
    name: "positionsOf",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ name: "ids", type: "uint256[]" }],
  },
  {
    type: "function",
    name: "poolOf",
    stateMutability: "view",
    inputs: [{ name: "positionId", type: "uint256" }],
    outputs: [
      { name: "poolId", type: "bytes32" },
      { name: "owner", type: "address" },
    ],
  },
  {
    type: "function",
    name: "ownedPool",
    stateMutability: "view",
    inputs: [
      { name: "positionId", type: "uint256" },
      { name: "account", type: "address" },
    ],
    outputs: [
      { name: "poolId", type: "bytes32" },
      { name: "owned", type: "bool" },
    ],
  },
  {
    type: "function",
    name: "poolTokens",
    stateMutability: "view",
    inputs: [{ name: "poolId", type: "bytes32" }],
    outputs: [
      { name: "token0", type: "address" },
      { name: "token1", type: "address" },
      { name: "pool", type: "address" },
    ],
  },
  {
    type: "function",
    name: "poolSqrtPriceX96",
    stateMutability: "view",
    inputs: [{ name: "poolId", type: "bytes32" }],
    outputs: [{ name: "", type: "uint256" }],
  },
  { type: "function", name: "MAX_BAND_BPS", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "uint256" }] },
  // KeeperTwapGuard (AUDIT-2026-11-22 RC-2): on the keeper path the venue acts only while the pool's live tick is
  // within MAX_DEVIATION_TICKS of its WINDOW-second average, and fails closed when the pool cannot answer `observe`.
  { type: "error", name: "SpotFarFromTwap", inputs: [{ name: "pool", type: "address" }, { name: "spotTick", type: "int24" }, { name: "twapTick", type: "int24" }, { name: "maxDeviationTicks", type: "int24" }] },
  { type: "error", name: "TwapUnavailable", inputs: [{ name: "pool", type: "address" }] },
  { type: "error", name: "PriceOutOfBand", inputs: [{ name: "sqrtPriceX96", type: "uint256" }, { name: "min", type: "uint160" }, { name: "max", type: "uint160" }] },
  { type: "error", name: "BandRequired", inputs: [] },
  { type: "error", name: "BandTooWide", inputs: [{ name: "min", type: "uint160" }, { name: "max", type: "uint160" }, { name: "maxBps", type: "uint256" }] },
  { type: "error", name: "EnumerationFailed", inputs: [{ name: "reason", type: "bytes" }] },
  // Slice A (2026-09-10, RISKS §12): `positionsOf` names why it refused. `fault` is the venue's
  // EnumerationFault enum as a uint8 — named from @zyo/shared LP_ENUMERATION_FAULTS, whose order
  // verify-abi pins against the Solidity source.
  { type: "error", name: "EngineUnreachable", inputs: [] },
  { type: "error", name: "EnumerationAmbiguous", inputs: [{ name: "fault", type: "uint8" }, { name: "index", type: "uint256" }, { name: "data", type: "bytes" }] },
  { type: "error", name: "PriceUnreadable", inputs: [{ name: "pool", type: "address" }] },
] as const;

/**
 * CollateralRegistry — read by the venue-aware reader (audit wave 2, M-HIGH-2): which venue each
 * collateral asset currently resolves to (`venueOf`), every venue it was pointed at before
 * (`previousVenues`, kept by `acceptVenue` so positions opened there stay reachable), and whether
 * the asset is enabled. Read once per tick; nothing about a venue is cached across ticks.
 */
export const collateralRegistryAbi = [
  {
    type: "function",
    name: "venueOf",
    stateMutability: "view",
    inputs: [{ name: "asset", type: "address" }],
    outputs: [{ name: "", type: "address" }],
  },
  {
    type: "function",
    name: "isEnabled",
    stateMutability: "view",
    inputs: [{ name: "asset", type: "address" }],
    outputs: [{ name: "", type: "bool" }],
  },
  {
    type: "function",
    name: "previousVenues",
    stateMutability: "view",
    inputs: [{ name: "asset", type: "address" }],
    outputs: [{ name: "", type: "address[]" }],
  },
] as const;

/**
 * AaveV3Venue — `PROVIDER()` is what identifies a venue as the `AaveV3Venue` over the pool the
 * keeper's G1–G4 valuation reads directly; such a venue is cross-checked against that pool snapshot
 * instead of against the feed-implied bounds (services/venues.ts).
 */
export const aaveVenueAbi = [
  { type: "function", name: "PROVIDER", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "address" }] },
] as const;

/**
 * ICollateralVenue — the views the venue-aware reader calls on EVERY venue the registry names for an
 * account's collateral (`venueOf` and `previousVenues`), whatever the venue is built over (audit
 * wave 2, M-HIGH-2). `healthFactor` is WAD with `type(uint256).max` for no debt; on Morpho it is the
 * WORST market's; `debt` and `collateral` are raw token units; `liquidationThresholdBps` is read
 * live (Aave's LT, Morpho's LLTV). Pinned by verify-abi against the interface artifact AND against
 * `MorphoBlueVenue`, so the Morpho venue is known to answer exactly these selectors.
 */
export const collateralVenueAbi = [
  {
    type: "function",
    name: "healthFactor",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "debt",
    stateMutability: "view",
    inputs: [
      { name: "account", type: "address" },
      { name: "asset", type: "address" },
    ],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "collateral",
    stateMutability: "view",
    inputs: [
      { name: "account", type: "address" },
      { name: "asset", type: "address" },
    ],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "liquidationThresholdBps",
    stateMutability: "view",
    inputs: [{ name: "asset", type: "address" }],
    outputs: [{ name: "", type: "uint256" }],
  },
  { type: "function", name: "enabled", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "bool" }] },
] as const;

/**
 * Next up 118: the MorphoBlueVenue views the reader uses to learn every market the venue holds (`collaterals`, whose
 * markets `debt()` sums) and which Morpho market holds each collateral, so
 * it can ask MORPHO ITSELF whether the account owes in that market (`morphoBlueAbi.position`). Neither is on
 * ICollateralVenue (Aave has no markets). Pinned by verify-abi against MorphoBlueVenue and GuardedMorphoBlueVenue.
 */
export const morphoVenueViewsAbi = [
  { type: "function", name: "MORPHO", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "address" }] },
  { type: "function", name: "collaterals", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "address[]" }] },
  {
    type: "function",
    name: "marketIdOf",
    stateMutability: "view",
    inputs: [{ name: "asset", type: "address" }],
    outputs: [{ name: "id", type: "bytes32" }],
  },
] as const;

/**
 * Morpho Blue's own views (`contracts/src/interfaces/IMorphoBlue.sol`; VERIFIED-BASE-FACTS Addendum 36, `position`
 * read live at block 64,040,535). `position(id, account).borrowShares` is zero exactly when the account owes nothing in
 * that market (`MorphoBlueVenue._marketDebt`); `idToMarketParams` lets the reader check a venue's market id against
 * Morpho rather than take the venue's word. Pinned by verify-abi against the IMorphoBlue artifact and by selector.
 */
export const morphoBlueAbi = [
  {
    type: "function",
    name: "position",
    stateMutability: "view",
    inputs: [
      { name: "id", type: "bytes32" },
      { name: "user", type: "address" },
    ],
    outputs: [
      { name: "supplyShares", type: "uint256" },
      { name: "borrowShares", type: "uint128" },
      { name: "collateral", type: "uint128" },
    ],
  },
  {
    type: "function",
    name: "idToMarketParams",
    stateMutability: "view",
    inputs: [{ name: "id", type: "bytes32" }],
    outputs: [
      { name: "loanToken", type: "address" },
      { name: "collateralToken", type: "address" },
      { name: "oracle", type: "address" },
      { name: "irm", type: "address" },
      { name: "lltv", type: "uint256" },
    ],
  },
] as const;

/**
 * GuardedMorphoBlueVenue's entry check (MASTER-PLAN D18, D22) — read by the keeper once per tick, ONLY to
 * warn an owner holding cbZEC that the guard would refuse a new entry right now. It never feeds a valuation
 * or gates an action. `checkEntry` returns nothing: it passes, or reverts with the venue's own errors or
 * the ChainlinkOracleAdapter's, listed below so a revert decodes to its name. Functions pinned by
 * verify-abi against the GuardedMorphoBlueVenue artifact; every error selector pinned against the
 * committed bundle (`contracts/abi/oilskin-abi.json`) by `agent/test/cbzec-guard-alert.test.ts`.
 */
export const guardedMorphoVenueAbi = [
  {
    type: "function",
    name: "entryGuardOf",
    stateMutability: "view",
    inputs: [{ name: "", type: "address" }],
    outputs: [{ name: "", type: "address" }],
  },
  { type: "function", name: "checkEntry", stateMutability: "view", inputs: [{ name: "collateralToken", type: "address" }], outputs: [] },
] as const;

export const entryGuardErrorsAbi = [
  { type: "error", name: "GuardPriceZero", inputs: [{ name: "collateralToken", type: "address" }] },
  {
    type: "error",
    name: "MarketOracleDiverges",
    inputs: [
      { name: "collateralToken", type: "address" },
      { name: "marketPrice", type: "uint256" },
      { name: "guardPrice", type: "uint256" },
      { name: "gapBps", type: "uint256" },
    ],
  },
  {
    type: "error",
    name: "StalePrice",
    inputs: [
      { name: "updatedAt", type: "uint256" },
      { name: "nowTs", type: "uint256" },
      { name: "maxAge", type: "uint256" },
    ],
  },
  {
    type: "error",
    name: "PegBreak",
    inputs: [
      { name: "feedPrice", type: "uint256" },
      { name: "twapPrice", type: "uint256" },
      { name: "deviationBps", type: "uint256" },
    ],
  },
  { type: "error", name: "SequencerDown", inputs: [{ name: "answer", type: "int256" }] },
  { type: "error", name: "SequencerFeedUninitialized", inputs: [] },
  {
    type: "error",
    name: "SequencerGracePeriodNotOver",
    inputs: [
      { name: "startedAt", type: "uint256" },
      { name: "nowTs", type: "uint256" },
      { name: "gracePeriod", type: "uint256" },
    ],
  },
  { type: "error", name: "NonPositivePrice", inputs: [{ name: "answer", type: "int256" }] },
  {
    type: "error",
    name: "RoundNotComplete",
    inputs: [
      { name: "roundId", type: "uint80" },
      { name: "answeredInRound", type: "uint80" },
    ],
  },
  {
    type: "error",
    name: "FutureTimestamp",
    inputs: [
      { name: "updatedAt", type: "uint256" },
      { name: "nowTs", type: "uint256" },
    ],
  },
] as const;

/** AerodromeSwapAdapter — the keeper never calls it directly; it decodes its reverts. */
/** `AerodromeSwapAdapter.ROUTER()` — the SwapRouter it swaps through (Next up 11's start check). Pinned by verify-abi. */
export const aerodromeSwapAdapterRouterAbi = [
  { type: "function", name: "ROUTER", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "address" }] },
] as const;

export const swapAdapterAbi = [
  {
    type: "function",
    name: "minOutFor",
    stateMutability: "pure",
    inputs: [
      { name: "amountIn", type: "uint256" },
      { name: "quotedIn", type: "uint256" },
      { name: "quotedOut", type: "uint256" },
      { name: "maxSlippageBps", type: "uint16" },
    ],
    outputs: [{ name: "", type: "uint256" }],
  },
  { type: "function", name: "MAX_SLIPPAGE_BPS", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "uint16" }] },
  { type: "error", name: "ZeroQuote", inputs: [] },
  { type: "error", name: "SlippageTooHigh", inputs: [{ name: "bps", type: "uint16" }, { name: "cap", type: "uint16" }] },
  { type: "error", name: "InsufficientOutput", inputs: [{ name: "out", type: "uint256" }, { name: "minOut", type: "uint256" }] },
] as const;

/**
 * SlipstreamLpVenue — the direct venue over the cbZEC/USDC pool (2026-09-11). The keeper reads the
 * same ILpVenue views it reads on the engine venue, asks `ownedPool` because a staked id is the
 * gauge's on the NFT's books, and decodes the venue's own refusals. `positionsOf` there fails
 * closed with `PositionsUnreadable(bytes)` when the gauge or the position manager did not answer.
 */
export const directLpVenueAbi = [
  ...lpVenueAbi.filter((x) => x.type === "function" && ["closeMany", "positionsOf", "poolOf", "ownedPool", "poolTokens", "poolSqrtPriceX96", "MAX_BAND_BPS"].includes(x.name)),
  // RT-20261129-11 (Next up 119): every position the venue mints, staked or not, for the account named — the keeper's
  // record of an account's own positions (only the venue can emit it; `services/lpMints.ts`).
  {
    type: "event",
    name: "LpMinted",
    anonymous: false,
    inputs: [
      { name: "account", type: "address", indexed: true },
      { name: "positionId", type: "uint256", indexed: true },
      { name: "tickLower", type: "int24", indexed: false },
      { name: "tickUpper", type: "int24", indexed: false },
      { name: "liquidity", type: "uint128", indexed: false },
      { name: "used0", type: "uint256", indexed: false },
      { name: "used1", type: "uint256", indexed: false },
      { name: "staked", type: "bool", indexed: false },
    ],
  },
  {
    type: "function",
    name: "positionRange",
    stateMutability: "view",
    inputs: [
      { name: "positionId", type: "uint256" },
      { name: "account", type: "address" },
    ],
    outputs: [
      { name: "tickLower", type: "int24" },
      { name: "tickUpper", type: "int24" },
      { name: "liquidity", type: "uint128" },
      { name: "staked", type: "bool" },
    ],
  },
  {
    type: "function",
    name: "unstakedOverflow",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [
      { name: "held", type: "uint256" },
      { name: "scanned", type: "uint256" },
    ],
  },
  { type: "error", name: "PositionsUnreadable", inputs: [{ name: "reason", type: "bytes" }] },
  { type: "error", name: "PriceUnreadable", inputs: [{ name: "pool", type: "address" }] },
  { type: "error", name: "PriceOutOfBand", inputs: [{ name: "sqrtPriceX96", type: "uint256" }, { name: "min", type: "uint160" }, { name: "max", type: "uint160" }] },
  { type: "error", name: "BandRequired", inputs: [] },
  { type: "error", name: "BandTooWide", inputs: [{ name: "min", type: "uint160" }, { name: "max", type: "uint160" }, { name: "maxBps", type: "uint256" }] },
  { type: "error", name: "PoolInactive", inputs: [{ name: "poolId", type: "bytes32" }] },
  { type: "error", name: "NotPositionOwner", inputs: [{ name: "positionId", type: "uint256" }, { name: "owner", type: "address" }] },
  { type: "error", name: "RangeExcludesPrice", inputs: [{ name: "tick", type: "int24" }, { name: "tickLower", type: "int24" }, { name: "tickUpper", type: "int24" }] },
] as const;

/**
 * SlipstreamPoolSwapAdapter — the pool-direct adapter the direct venue's leg swaps through; the
 * keeper never calls it directly and decodes its reverts (a partial fill or a pool paying less
 * than it says is refused by name, never half-done).
 */
export const poolSwapAdapterAbi = [
  ...swapAdapterAbi,
  { type: "error", name: "PartialFill", inputs: [{ name: "amountIn", type: "uint256" }, { name: "consumed", type: "uint256" }] },
  { type: "error", name: "NotPoolPair", inputs: [{ name: "tokenIn", type: "address" }, { name: "tokenOut", type: "address" }] },
  { type: "error", name: "WrongRoute", inputs: [{ name: "given", type: "int24" }, { name: "expected", type: "int24" }] },
  { type: "error", name: "NotPool", inputs: [{ name: "caller", type: "address" }] },
  { type: "error", name: "NoSwapInFlight", inputs: [] },
] as const;

export const erc20BalanceAbi = [
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "decimals",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint8" }],
  },
] as const;

/**
 * Aerodrome Slipstream CL pool — the keeper reads `tickSpacing()` from the pool
 * behind an engine poolId to build the adapter's `routeData`
 * (`abi.encode(int24 tickSpacing)`). No in-repo artifact exists for a live
 * pool; the selector is pinned in scripts/verify-abi.mjs.
 */
/**
 * `factory()` on a Slipstream pool and on the SwapRouter (Next up 11): the start check that every served
 * engine pool sits on the factory the SwapRouter resolves pools from. Pinned by verify-abi against
 * `ISlipstreamPool`.
 */
export const factoryViewAbi = [
  { type: "function", name: "factory", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "address" }] },
] as const;

export const clPoolAbi = [
  { type: "function", name: "tickSpacing", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "int24" }] },
] as const;

/**
 * Selectors of the ROOT calls the keeper needs grants for (pinned by verify-abi).
 *
 * There is exactly one. The keeper's whole plan is one `StrategyRouter.unwind`
 * per pool — the router closes the LP ids itself through the nested path — so
 * the single `Permission` the user signs covers every rung. A separate root
 * `SnuggleLpVenue.closeMany` (what the keeper planned before fix round 1) was
 * outside that grant, and every protective rung was refused (audit C-HIGH-1).
 */
export const GRANT_SELECTORS = {
  "StrategyRouter.unwind": toFunctionSelector(
    "unwind((address,uint256[],(uint160,uint160),(uint256,uint256,uint16,bytes),uint256,uint256,uint256))"
  ),
  /** The cross-chain rung action's grant (D6 / A5.1): the same target, its own selector, a USDC budget. */
  "StrategyRouter.closeLpAndBurn": toFunctionSelector(
    "closeLpAndBurn((uint256[],(uint160,uint160),(uint256,uint256,uint16,bytes),uint256,uint256,uint32,uint256))"
  ),
} as const;

/**
 * Circle's CCTP V2 events the keeper reads off a burn receipt (`docs/VERIFIED-SOLANA-FACTS.md` Addendum 3,
 * transcribed from the verified implementations; NOT in the ABI bundle, which covers our own contracts —
 * test/burn.test.ts pins each topic to shared's keccak of the recorded signature instead).
 */
export const cctpMessengerAbi = [
  {
    type: "event",
    name: "DepositForBurn",
    inputs: [
      { name: "burnToken", type: "address", indexed: true },
      { name: "amount", type: "uint256", indexed: false },
      { name: "depositor", type: "address", indexed: true },
      { name: "mintRecipient", type: "bytes32", indexed: false },
      { name: "destinationDomain", type: "uint32", indexed: false },
      { name: "destinationTokenMessenger", type: "bytes32", indexed: false },
      { name: "destinationCaller", type: "bytes32", indexed: false },
      { name: "maxFee", type: "uint256", indexed: false },
      { name: "minFinalityThreshold", type: "uint32", indexed: true },
      { name: "hookData", type: "bytes", indexed: false },
    ],
  },
] as const;

export const cctpTransmitterAbi = [
  { type: "event", name: "MessageSent", inputs: [{ name: "message", type: "bytes", indexed: false }] },
] as const;

/**
 * The grant the web must sign for the keeper, in full. `allowCallback` MUST be
 * true: the router acts back on the account (`execNestedPeripheral`) and a
 * grant without it fails with `NotActivePeripheral()` raised inside the
 * router's frame — a mis-issued grant, not a market condition.
 */
export const KEEPER_GRANT_SHAPE = {
  targetRole: "StrategyRouter",
  selector: GRANT_SELECTORS["StrategyRouter.unwind"],
  allowCallback: true,
} as const;

// ---------------------------------------------------------------------------
// HyperliquidPerpVenue — the perps keeper's one root call and the views it reads (BUILD-PLAN Stream D,
// step D4, 2026-09-26). Transcribed from contracts/src/venues/HyperliquidPerpVenue.sol; `scripts/verify-abi.mjs`
// diffs every item against contracts/out/HyperliquidPerpVenue.sol/HyperliquidPerpVenue.json.
// ---------------------------------------------------------------------------

/** `PerpGrant` as `perpGrantOf` returns it (design §3). */
export const perpGrantStruct = {
  type: "tuple",
  components: [
    { name: "keeper", type: "address" },
    { name: "expiry", type: "uint40" },
    { name: "period", type: "uint40" },
    { name: "periodStart", type: "uint40" },
    { name: "allowedRungs", type: "uint8" },
    { name: "topUpUsdcPerPeriod", type: "uint64" },
    { name: "reduceSzPerPeriod", type: "uint64" },
    { name: "maxSlippageBps", type: "uint16" },
    { name: "topUpSpent", type: "uint64" },
    { name: "reduceSpent", type: "uint64" },
    { name: "epoch", type: "uint256" },
  ],
} as const;

export const hyperliquidPerpVenueAbi = [
  // ---- deploy-time immutables the keeper cross-checks against the shared facts at startup
  { type: "function", name: "PERP_ASSET", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "uint32" }] },
  { type: "function", name: "SZ_DECIMALS", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "uint8" }] },
  { type: "function", name: "MAX_LEVERAGE", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "uint8" }] },
  { type: "function", name: "USDC_TOKEN_INDEX", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "uint64" }] },
  { type: "function", name: "USDC_WEI_DECIMALS", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "uint8" }] },
  { type: "function", name: "USDC_EVM_DECIMALS", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "uint8" }] },
  { type: "function", name: "MAX_MARK_ORACLE_DEVIATION_BPS", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "uint256" }] },
  { type: "function", name: "MIN_ENTRY_MARGIN_BPS", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "uint256" }] },
  { type: "function", name: "MAX_NOTIONAL_E6", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "uint256" }] },
  { type: "function", name: "DEFAULT_RESERVE_MULTIPLE_BPS", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "uint256" }] },
  { type: "function", name: "mmrBps", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "uint256" }] },
  { type: "function", name: "minEntryDistanceBps", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "uint256" }] },
  // ---- per-account records
  {
    type: "function",
    name: "entryOf",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [
      { name: "distanceBps", type: "uint32" },
      { name: "hfBps", type: "uint32" },
      { name: "sz", type: "uint64" },
      { name: "reserveE6", type: "uint64" },
      { name: "at", type: "uint40" },
    ],
  },
  { type: "function", name: "perpGrantOf", stateMutability: "view", inputs: [{ name: "account", type: "address" }], outputs: [{ name: "", ...perpGrantStruct }] },
  { type: "function", name: "reserveMultipleBps", stateMutability: "view", inputs: [{ name: "account", type: "address" }], outputs: [{ name: "multipleBps", type: "uint256" }] },
  { type: "function", name: "baseRecipient", stateMutability: "view", inputs: [{ name: "account", type: "address" }], outputs: [{ name: "recipient", type: "bytes32" }] },
  // the block of the account's last HyperCore-moving owner action (SC-1); the keeper waits out its CoreWriter window (K-3)
  { type: "function", name: "lastOwnerActionBlock", stateMutability: "view", inputs: [{ name: "account", type: "address" }], outputs: [{ name: "", type: "uint256" }] },
  {
    type: "function",
    name: "health",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [
      { name: "hasPosition", type: "bool" },
      { name: "szi", type: "int64" },
      { name: "markRaw", type: "uint64" },
      { name: "accountValueE6", type: "int64" },
      { name: "ntlE6", type: "uint256" },
      { name: "distanceBps", type: "uint256" },
      { name: "hfBps", type: "uint256" },
      { name: "spotE6", type: "uint256" },
    ],
  },
  // ---- the keeper's one instruction
  {
    type: "function",
    name: "protect",
    stateMutability: "nonpayable",
    inputs: [
      { name: "rung", type: "uint8" },
      { name: "topUpE6", type: "uint64" },
      { name: "reduceSz", type: "uint64" },
    ],
    outputs: [],
  },
  // ---- events the keeper reads back
  {
    type: "event",
    name: "Protected",
    inputs: [
      { name: "account", type: "address", indexed: true },
      { name: "keeper", type: "address", indexed: true },
      { name: "rung", type: "uint8", indexed: false },
      { name: "hfBps", type: "uint32", indexed: false },
      { name: "topUpE6", type: "uint64", indexed: false },
      { name: "reduceSz", type: "uint64", indexed: false },
    ],
  },
  {
    type: "event",
    name: "EntryRecorded",
    inputs: [
      { name: "account", type: "address", indexed: true },
      { name: "distanceBps", type: "uint32", indexed: false },
      { name: "hfBps", type: "uint32", indexed: false },
      { name: "sz", type: "uint64", indexed: false },
      { name: "reserveE6", type: "uint64", indexed: false },
    ],
  },
  { type: "event", name: "EntryCleared", inputs: [{ name: "account", type: "address", indexed: true }] },
  // Next up 110: the monitor's "a short was just opened" signal — `open` emits it with account = msg.sender, after the
  // owner-path check, so no one can make it name another account.
  {
    type: "event",
    name: "ShortOpened",
    inputs: [
      { name: "account", type: "address", indexed: true },
      { name: "sz", type: "uint64", indexed: false },
      { name: "markRaw", type: "uint64", indexed: false },
      { name: "distanceBps", type: "uint32", indexed: false },
      { name: "hfBps", type: "uint32", indexed: false },
      { name: "reserveE6", type: "uint64", indexed: false },
    ],
  },
  // ---- every refusal `protect` can raise, so a simulation decodes to its real name
  { type: "error", name: "NotKeeperPath", inputs: [] },
  { type: "error", name: "NoPosition", inputs: [] },
  { type: "error", name: "IsolatedMarginOnly", inputs: [] },
  { type: "error", name: "PositionIsolated", inputs: [] },
  { type: "error", name: "NoEntry", inputs: [] },
  { type: "error", name: "VenueParamsChanged", inputs: [{ name: "szDecimals", type: "uint8" }, { name: "maxLeverage", type: "uint8" }] },
  { type: "error", name: "MarkOracleDeviation", inputs: [{ name: "mark", type: "uint64" }, { name: "oracle", type: "uint64" }, { name: "deviationBps", type: "uint256" }] },
  { type: "error", name: "OtherPositionsOpen", inputs: [{ name: "ntlPos", type: "uint64" }, { name: "ntlE6", type: "uint256" }] },
  { type: "error", name: "ReserveShort", inputs: [{ name: "heldE6", type: "uint256" }, { name: "requiredE6", type: "uint256" }] },
  { type: "error", name: "ReduceExceedsPosition", inputs: [{ name: "wanted", type: "uint64" }, { name: "size", type: "uint64" }] },
  { type: "error", name: "NotGrantedKeeper", inputs: [{ name: "keeper", type: "address" }] },
  { type: "error", name: "GrantExpired", inputs: [{ name: "expiry", type: "uint40" }] },
  { type: "error", name: "GrantEpochStale", inputs: [{ name: "grantEpoch", type: "uint256" }, { name: "accountEpoch", type: "uint256" }] },
  { type: "error", name: "RungNotAllowed", inputs: [{ name: "rung", type: "uint8" }] },
  { type: "error", name: "RungNotCrossed", inputs: [{ name: "rung", type: "uint8" }, { name: "hfBps", type: "uint32" }, { name: "thresholdBps", type: "uint32" }] },
  { type: "error", name: "ReduceNotAllowedAtRung", inputs: [{ name: "rung", type: "uint8" }] },
  { type: "error", name: "TopUpBudgetExceeded", inputs: [{ name: "wanted", type: "uint64" }, { name: "remaining", type: "uint64" }] },
  { type: "error", name: "ReduceBudgetExceeded", inputs: [{ name: "wanted", type: "uint64" }, { name: "remaining", type: "uint64" }] },
  { type: "error", name: "NothingToDo", inputs: [] },
  { type: "error", name: "OrderBelowMinimum", inputs: [{ name: "valueE6", type: "uint256" }, { name: "minimumE6", type: "uint256" }] },
  { type: "error", name: "PrecompileReadFailed", inputs: [{ name: "precompile", type: "address" }] },
  { type: "error", name: "NotAShort", inputs: [{ name: "szi", type: "int64" }] },
  { type: "error", name: "ZeroNotional", inputs: [] },
  { type: "error", name: "EntryTooThinForLadder", inputs: [{ name: "hfBps", type: "uint256" }] },
] as const;

/**
 * The perps keeper's ONE root call, under its own `Permission` on (venue, `protect`) — a separate process
 * from the Base keeper with a separate key, so this is a separate set from `GRANT_SELECTORS` and the
 * verifier keeps the Base set at exactly two.
 */
export const PERP_GRANT_SELECTORS = {
  "HyperliquidPerpVenue.protect": toFunctionSelector("protect(uint8,uint64,uint64)"),
} as const;

/** The `Permission` the perps wizard must issue: `protect`, with `allowCallback` — the venue acts back on the account through `execFromPeripheral`. */
export const PERP_KEEPER_GRANT_SHAPE = {
  selector: PERP_GRANT_SELECTORS["HyperliquidPerpVenue.protect"],
  allowCallback: true,
} as const;
