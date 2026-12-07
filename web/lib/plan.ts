/**
 * The exact calls a user signs — built from the wizard selection so Review
 * prints them verbatim and Sign sends them in order. Calling convention from
 * CONTRACT-ABI-DELTA.md (encoded ONLY from the generated ABI):
 *
 *   first-time user:   factory.createAccountAndExec([{router, 0, open…, callback: true}])
 *   existing account:  account.execWithCallback(router, 0, open…)
 *   hold (no LP):      StrategyRouter.openBorrowOnly — NOT a hand-built
 *                      execBatch([permit2, supply, borrow]). That batch used to
 *                      skip the entry health-factor floor and opened first-time
 *                      users at HF 1.07 against an advertised 1.55; the venue
 *                      now enforces the floor itself, so the batch reverts.
 *   unwind:            account.execWithCallback(router, 0, unwind(u))
 *   claim:             account.execBatch([lpVenue.claim(ids, band, deadline), router.sweep(tokens)])
 *                      — both with callback: true
 *   keeper protection: account.grant(keeper, Permission{router, unwind, …, allowCallback: true})
 *
 * `callback` is the peripheral opt-in and defaults FALSE: a plain `exec` gives
 * the target NO rights over the account. The router, the venues and the swap
 * adapter act back on the account, so they need it; a token, a pool or Permit2
 * never does and never gets it.
 *
 * The Permit2 SPENDER is the account address (predicted by factory.accountOf
 * before it exists). Every wallet prompt carries one plain sentence (`plain`)
 * for a user who has never used DeFi, and every hex value in `args` is
 * labelled. Nothing is signable until the addresses come from a deployment.
 */
import { encodeAbiParameters, encodeFunctionData, keccak256, maxUint256, type Address, type Hex } from "viem";
import { ENTRY_HF_FLOOR, RANGE_WIDTH_BOUNDS, lpParamsToChain, type CollateralSymbol, type LpParams } from "@zyo/shared";
import { BASE_TOKENS, COLLATERAL_ASSETS, PERMIT2, CHAIN_ID } from "./chain";
import { ERC20_ABI } from "./abi/aave";
import { ABI_STATUS, ACCOUNT_ABI, FACTORY_ABI, LP_VENUE_ABI, ROUTER_ABI, SELECTORS } from "./abi/oilskin";
import { toAtomic } from "./math";
import type { PriceBand } from "./tickmath";
import type { EarlyPenalty, EarlyPenaltyRead, KeeperListSince } from "./reads";
import type { SizingBasis } from "./keeper";
import { CBZEC_SIZING_MARGIN_BPS } from "./cbzec";

export const DEADLINE_MINUTES = 20;
/** Product policy: price may move this much between quote and execution before the venue refuses (Simple mode). */
export const DEFAULT_BAND_TOLERANCE_BPS = 100;
/** Advanced mode may widen the band up to this; beyond it the UI refuses (a sandwich would eat the difference). */
export const MAX_BAND_TOLERANCE_BPS = 300;
/** AerodromeSwapAdapter.MAX_SLIPPAGE_BPS — the hard on-chain cap on a swap's tolerance. */
export const CHAIN_MAX_SLIPPAGE_BPS = 500;
/** Product cap on the swap tolerance we will build. Tighter than the chain's, on purpose. */
export const MAX_SWAP_SLIPPAGE_BPS = MAX_BAND_TOLERANCE_BPS;
/** Keeper protection grant window (seconds) and expiry (days). */
export const KEEPER_GRANT_PERIOD_S = 86_400;
export const KEEPER_GRANT_EXPIRY_DAYS = 30;

/** The exact selector the keeper grant authorises, read from the generated ABI — never typed. */
export const UNWIND_SIGNATURE = "unwind((address,uint256[],(uint160,uint160),(uint256,uint256,uint16,bytes),uint256,uint256,uint256))" as const;
export const UNWIND_SELECTOR: Hex = SELECTORS.StrategyRouter[UNWIND_SIGNATURE];

/** What the deployment looks like from the web's side. Read from chain via readDeployment(); DEMO_DEPLOYMENT in demo mode. */
export interface Deployment {
  factory: Address;
  router: Address;
  registry: Address;
  lpVenue: Address;
  /**
   * The direct Slipstream venue over the cbZEC/USDC pool (`router.LP_VENUE_DIRECT()`), or null on a
   * deployment without one (2026-09-11). Its positions are NPM tokens staked in the pool's gauge,
   * enumerated by `positionsOf` there; a claim on one of them targets this venue, not the engine's.
   */
  lpVenueDirect: Address | null;
  aaveVenue: Address;
  /** AerodromeSwapAdapter — the contract that enforces the swap floor (router.SWAP()). */
  swapAdapter: Address;
  engine: Address;
  keeper: Address | null;
  /**
   * Collateral assets the registry points at a venue this app (and the keeper) cannot read through
   * `ICollateralVenue`. Account reads go through that interface to every venue the registry names,
   * so this is non-empty only for a venue that does not answer it; a position there is invisible
   * here and to the keeper, which refuses to start on it (audit wave 2, M-HIGH-2). Empty = every
   * enabled asset resolves to a venue that answers — the Aave venue, the Morpho venue, or another.
   */
  unsupportedVenues: CollateralSymbol[];
  /** The registry's `isEnabled` per asset, as read (unreadable = false). The cbZEC lane opens on this, never on the shared flag. */
  registryEnabled: Partial<Record<CollateralSymbol, boolean>>;
  /**
   * The registry's entry health-factor floor (`CollateralRegistry.entryHfFloorWad`), the slider's
   * minimum and the venue's refusal line (BUILD-PLAN-2026-09-12 D7). Read from chain; the shared
   * constant in demo mode.
   */
  entryHfFloor: number;
  /** The same floor exactly as read, WAD — what a cbZEC borrow is sized against. Absent in demo mode. */
  entryHfFloorWad?: bigint;
  /**
   * D26: the registry owner has closed new liquidity positions (`CollateralRegistry.lpEntriesClosed`). True when
   * the read did not answer (fails closed). Hold, spot, closing and every exit are unaffected.
   */
  lpEntriesClosed: boolean;
  /**
   * Why, as the registry's reason CODE (`lpEntriesReason`, RT-20261129-8): the site shows its own fixed sentence for
   * it (`lpEntriesClosedLine`), never text from chain. 0 when none, unread or unknown.
   */
  lpEntriesReason: number;
  /** True for the synthetic demo deployment (never signable). */
  demo: boolean;
}

export interface WriteSpec {
  address: Address;
  abi: readonly unknown[];
  functionName: string;
  args: readonly unknown[];
  data: Hex;
}

export interface PlannedCall {
  step: number;
  kind: "approve" | "permit-signature" | "open" | "unwind" | "claim" | "grant" | "revoke" | "topup" | "sweep" | "keeper-asset";
  /** What the wallet will show: a transaction (costs gas) or a signature (free, no transaction). */
  wallet: "transaction" | "signature";
  title: string;
  /** ONE plain sentence for a first-time user, shown before the wallet prompt. */
  plain: string;
  to: Address | null;
  /** Human label for `to` — a hex address is never shown alone. */
  toLabel: string;
  functionName: string;
  /** Every argument labelled; hex values carry their meaning in `value`. */
  args: { name: string; value: string }[];
  /** Technical detail for Advanced mode. */
  note: string;
  required: boolean;
  encodable: boolean;
  /** Calldata of the wallet transaction when it is fully known before signing. */
  data?: Hex;
}

const ZERO32 = `0x${"0".repeat(64)}` as Hex;
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const utc = (unixSeconds: number) => new Date(unixSeconds * 1000).toISOString().replace("T", " ").slice(0, 16) + " UTC";

/**
 * One entry of an `execBatch` / `createAccountAndExec` list.
 * `callback` FALSE = a plain call: the target gets no rights over the account.
 * Only set it true for code that must act back on the account (router, venues,
 * swap adapter). CONTRACT-ABI-DELTA §1.
 */
export interface AccountCall {
  target: Address;
  value: bigint;
  data: Hex;
  callback: boolean;
}

export function plainCall(target: Address, data: Hex): AccountCall {
  return { target, value: 0n, data, callback: false };
}
export function peripheralCall(target: Address, data: Hex): AccountCall {
  return { target, value: 0n, data, callback: true };
}

// ---------------------------------------------------------------------------
// Swap quote (unwind)
// ---------------------------------------------------------------------------

/**
 * The quote the router hands the swap adapter. There is no longer any way to
 * say "accept one base unit": the adapter enforces
 * `amountIn × quotedOut / quotedIn × (10000 − maxSlippageBps) / 10000` on the
 * amount actually swapped, and reverts `ZeroQuote()` on a zero.
 */
export interface SwapQuote {
  /** Input the quote was taken for, base units of the non-USDC pool token. */
  quotedIn: bigint;
  /** USDC that quote promised for `quotedIn`, base units. */
  quotedOut: bigint;
  /** Tolerance below the quoted rate, bps. Capped at 500 on chain, at MAX_SWAP_SLIPPAGE_BPS here. */
  maxSlippageBps: number;
  /** abi.encode(int24 tickSpacing) for Slipstream. */
  routeData: Hex;
}

/** Everything the UI needs to SHOW a quote honestly, beside the four fields the chain sees. */
export interface QuotedSwap extends SwapQuote {
  tokenSymbol: string;
  tokenAddress: Address;
  tokenDecimals: number;
  tickSpacing: number;
  /** Where the price came from. */
  source: "aave-oracle" | "pool-spot";
  /** |pool − oracle| / oracle when both were readable; null when only one was. */
  crossCheckDelta: number | null;
  /**
   * Next up 1b (founder, 2026-11-28: "check and warn"): for a cbZEC leg, which Aave does not price, |pool − ZEC/USD| /
   * ZEC/USD against Chainlink's ZEC/USD (the dashboard's cbZEC price); null when not cbZEC or the feed was unreadable.
   * A warning only — an owner's close is never refused on it.
   */
  zecUsdDelta?: number | null;
  /** AerodromeSwapAdapter.minOutFor(quotedIn, quotedIn, quotedOut, maxSlippageBps) — READ from the adapter, not recomputed. */
  minOutForQuotedIn: bigint;
}

export function validateSwapQuote(q: SwapQuote): string[] {
  const errs: string[] = [];
  if (q.quotedIn <= 0n) errs.push("The swap quote has no input amount.");
  if (q.quotedOut <= 0n) errs.push("The swap quote has no output amount.");
  if (!Number.isInteger(q.maxSlippageBps) || q.maxSlippageBps < 1) errs.push("The swap tolerance must be at least 0.01%.");
  if (q.maxSlippageBps > MAX_SWAP_SLIPPAGE_BPS) errs.push(`The swap tolerance must be at most ${MAX_SWAP_SLIPPAGE_BPS / 100}% (the chain refuses above ${CHAIN_MAX_SLIPPAGE_BPS / 100}%).`);
  if (q.routeData === "0x") errs.push("The pool's tick spacing has not been read yet.");
  return errs;
}

export function encodeRouteData(tickSpacing: number): Hex {
  return encodeAbiParameters([{ type: "int24" }], [tickSpacing]);
}

/** Human amount from base units, for labelling a quote. */
function human(atomic: bigint, decimals: number, dp = 6): string {
  const neg = atomic < 0n;
  const a = neg ? -atomic : atomic;
  const base = 10n ** BigInt(decimals);
  const whole = a / base;
  const frac = (a % base).toString().padStart(decimals, "0").slice(0, dp).replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole.toString()}${frac ? `.${frac}` : ""}`;
}

// ---------------------------------------------------------------------------
// Open (LP or hold)
// ---------------------------------------------------------------------------

export interface OpenPlanInput {
  owner: Address;
  strategy: "lp" | "hold";
  accountDeployed: boolean;
  predictedAccount: Address | null;
  collateral: CollateralSymbol;
  collateralAmount: string;
  borrowUsdc: number;
  /**
   * The borrow in USDC base units, sized with the venue's own arithmetic (`cbZecBorrowAtomic`). Required for cbZEC
   * (MASTER-PLAN Next up 1, answer b: a float sized at the floor is refused by the venue); when present it is what
   * is encoded and shown, and `borrowUsdc` is display only.
   */
  borrowAtomic?: bigint;
  /**
   * The LP pool id the router takes — required for "lp": the engine's bytes32 for an engine pool,
   * or the pool address left-padded for a pool held on the direct Slipstream venue
   * (`@zyo/shared` `lpPoolId`). The router looks it up on the engine venue first, then the direct one.
   */
  enginePoolId?: `0x${string}`;
  /** Which venue serves the pool — decides the wording, never the encoding (the router resolves it). */
  poolVenue?: "engine" | "direct";
  poolLabel?: string;
  lpParams: LpParams;
  /** Current allowance of the collateral token to Permit2, if known. */
  permit2Allowance?: bigint;
  /**
   * Reduction 2 (FLOWS.md §9): the account's live keeper grant already covers this open (`grantCoversOpen`:
   * right shape, not about to lapse, every line at least the new sizing). The grant step is then planned as
   * not needed; `runOpen` reads the grant again at sign time and asks if it no longer covers.
   */
  existingGrantCovers?: boolean;
  /**
   * Review of Next up 44: the collateral's lending contracts as read before Review (`readExitVenues`), passed only when
   * the open needs the owner's explicit allow: the list holds more than the current one (the router does not let an
   * open consent to that), or the account's recorded list is out of date (the chain says the keeper would be paused).
   * The open then adds the allow, showing every contract before the button (founder, 2026-12-02).
   */
  keeperAssetVenues?: readonly Address[];
  /**
   * Every position the account holds was sized for the grant (all pools and tokens known). Only then may a
   * re-grant drop a live line it does not list; otherwise that line is carried forward (`mergeGrantLines`).
   */
  grantSizingComplete?: boolean;
  /**
   * Next up 130: the account read the grant was sized from (`sizingBasisOf`). At sign time `runOpen` re-reads the
   * account and refuses a re-grant when a position or a borrow appeared since (another tab): the stale sizing would
   * drop or shrink the line that position's unwind needs.
   */
  grantSizedFrom?: SizingBasis | null;
  deployment: Deployment | null;
  /** Unix seconds. */
  deadline: number;
  /** Price band tolerance for the LP deposit, bps of price. */
  bandToleranceBps: number;
  /** Ask for the keeper protection grant after opening. */
  keeperProtection: boolean;
  /** Entry health factor the venue will check against the registry floor, for the plain sentence. */
  entryHf?: number;
  /**
   * RT-20261126-23: the health factor the open must land at or above, before the cushion (`openMinHfWad`). The page
   * sets it to the lower of the HF shown and the slider's. A top-up of a book that already owes lower is not refused:
   * the router caps the minimum at the book's HF before the borrow. Absent = `entryHf`.
   */
  minEntryHf?: number;
}

/** The cushion under the stop for cbBTC / WETH borrows, bps: Aave's own app multiplies a max borrow by 0.99 (Addendum 31 §3). */
export const AAVE_LIKE_CUSHION_BPS = 100;

/**
 * RT-20261126-23: the minimum health factor the owner signs into the open (`minHealthFactor`, WAD): the HF shown on
 * Review less the founder's feed-move cushion for the collateral (2026-11-28, Next up 89: 1.3 % cbZEC, 1 % cbBTC /
 * WETH), so one ordinary price tick between Review and the block does not revert the open, but a lying price read or a
 * fall since Review that would land a "Sheltered 1.55" choice near the floor does (the router refuses `EntryHfTooLow`).
 * 0 = no HF given: the registry floor alone, as before.
 */
export function openMinHfWad(i: Pick<OpenPlanInput, "collateral" | "entryHf" | "minEntryHf">): bigint {
  const hf = i.minEntryHf ?? i.entryHf;
  if (hf === undefined || !Number.isFinite(hf) || hf <= 0) return 0n;
  const cushionBps = i.collateral === "cbZEC" ? CBZEC_SIZING_MARGIN_BPS : BigInt(AAVE_LIKE_CUSHION_BPS);
  return (BigInt(Math.floor(hf * 1e6)) * 10n ** 12n * (10_000n - cushionBps)) / 10_000n;
}

/** The borrow the chain will be asked for, in USDC base units: the sized bigint, or (cbBTC / WETH) the float to 6 places. */
export function openBorrowAtomic(i: Pick<OpenPlanInput, "collateral" | "borrowUsdc" | "borrowAtomic">): bigint {
  if (i.borrowAtomic !== undefined) {
    if (i.borrowAtomic <= 0n) throw new RangeError("the borrow must be positive");
    return i.borrowAtomic;
  }
  if (i.collateral === "cbZEC") throw new RangeError("a cbZEC borrow must be sized in base units (cbZecBorrowAtomic)");
  return toAtomic(i.borrowUsdc.toFixed(BASE_TOKENS.USDC.decimals), BASE_TOKENS.USDC.decimals);
}

export function buildOpenPlan(i: OpenPlanInput): PlannedCall[] {
  const asset = COLLATERAL_ASSETS[i.collateral];
  const collateralAtomic = toAtomic(i.collateralAmount, asset.decimals);
  // RT-4: every sentence names the amount the chain will move, in the token's own precision. Typed digits past
  // the token's decimals are dropped by toAtomic; the screen used to repeat them ("exactly 0.123456789 cbBTC")
  // over a permit for 0.12345678.
  const amountText = human(collateralAtomic, asset.decimals, asset.decimals);
  const borrowAtomic = openBorrowAtomic(i);
  const chainLp = lpParamsToChain(i.lpParams);
  if (i.strategy === "lp" && i.collateral === "cbZEC") throw new RangeError("cbZEC opens hold or spot only in stage 1");
  if (i.strategy === "lp" && !i.enginePoolId) throw new RangeError("lp strategy needs an engine pool id");
  const d = i.deployment;
  const abiOk = ABI_STATUS === "verified" && !!d && !d.demo;
  const account = i.predictedAccount;
  const hold = i.strategy === "hold";
  const calls: PlannedCall[] = [];
  let step = 1;
  const deadlineIso = utc(i.deadline);
  const usdcText = `${(Number(borrowAtomic) / 10 ** BASE_TOKENS.USDC.decimals).toLocaleString("en-US", { maximumFractionDigits: 2, minimumFractionDigits: 2 })} USDC`;
  // cbZEC lends on the Morpho cbZEC/USDC market through Oilskin's guarded venue (D18, D20); cbBTC and WETH on Aave.
  const morpho = i.collateral === "cbZEC";
  const venueText = morpho ? "the Morpho cbZEC/USDC market (through Oilskin's guarded lending venue)" : "Aave";

  const needsApprove = i.permit2Allowance === undefined || i.permit2Allowance < collateralAtomic;
  calls.push({
    step: step++,
    kind: "approve",
    wallet: "transaction",
    // "(one time)" used to be promised while /new never read the allowance, so it was asked on every open
    // (FLOWS.md §9 reduction 1). The page now reads it, and runOpen reads it again at sign time.
    title: `Allow Permit2 to move your ${asset.symbol} (once per token — skipped when already allowed)`,
    plain: `You are letting the standard Permit2 contract move ${asset.symbol} out of your wallet — but only when you later sign for an exact amount, so nothing moves in this step.`,
    to: asset.address,
    toLabel: `${asset.symbol} token contract`,
    functionName: "approve",
    args: [
      { name: "spender", value: `Permit2 (${short(PERMIT2)}, the canonical Uniswap Permit2)` },
      { name: "amount", value: "unlimited (standard for Permit2; every actual pull still needs your signature)" },
    ],
    note: "Standard ERC-20 approve(Permit2, max). Skipped automatically when the allowance already covers the amount.",
    required: needsApprove,
    encodable: true,
    data: encodeFunctionData({ abi: ERC20_ABI, functionName: "approve", args: [PERMIT2, maxUint256] }),
  });

  calls.push({
    step: step++,
    kind: "permit-signature",
    wallet: "signature",
    title: `Sign for exactly ${amountText} ${asset.symbol} to enter your Oilskin account`,
    plain: `This is a signature, not a transaction — it costs nothing and lets your own Oilskin account pull exactly ${amountText} ${asset.symbol} from your wallet, once, before ${deadlineIso}.`,
    to: PERMIT2,
    toLabel: "Permit2 (signature only, no transaction)",
    functionName: "PermitTransferFrom (EIP-712)",
    args: [
      { name: "token", value: `${asset.symbol} (${short(asset.address)})` },
      { name: "amount", value: `${amountText} ${asset.symbol} (${collateralAtomic} base units)` },
      { name: "spender", value: account ? `your Oilskin account (${short(account)})` : "your Oilskin account (address known once the factory is configured)" },
      { name: "deadline", value: deadlineIso },
    ],
    note: "Single-use unordered nonce; amount-bounded; expires at the deadline. Spender = the account address predicted by factory.accountOf(wallet).",
    required: true,
    encodable: !!account,
  });

  const sharedArgs = [
    { name: "collateralAsset", value: `${asset.symbol} (${short(asset.address)})` },
    { name: "collateralAmount", value: `${amountText} ${asset.symbol} (${collateralAtomic} base units)` },
    { name: "permit", value: "the signature from the previous step (nonce, deadline, signature)" },
    { name: "borrowAmount", value: `${usdcText} (${borrowAtomic} base units)` },
  ];
  const openArgs = hold
    ? [
        ...sharedArgs,
        { name: "deadline", value: deadlineIso },
        { name: "entry health-factor floor", value: `${morpho ? "the Morpho venue, after its ZEC price check," : "the Aave venue"} refuses the borrow if it would leave you below the registry's floor${i.entryHf ? ` — this position opens at ${i.entryHf.toFixed(2)}` : ""}` },
      ]
    : [
        ...sharedArgs,
        {
          name: "poolId",
          value:
            i.poolVenue === "direct"
              ? `${i.poolLabel ?? "pool"} — held directly on Aerodrome Slipstream through Oilskin's own venue (pool id = the pool address ${short(i.enginePoolId ?? ZERO32)}): the borrowed USDC is part-swapped through the pool itself, minted as a two-sided range centred on the price, and staked in the pool's gauge only while Aerodrome's Voter says that gauge is alive. It said not alive when last read (2026-11-16; Aerodrome's emissions stopped on 2026-10-22), so today the position is held unstaked: it earns the pool's swap fees and no AERO`
              : `${i.poolLabel ?? "pool"} — engine pool id ${short(i.enginePoolId ?? ZERO32)}`,
        },
        { name: "rangeWidthBps", value: `${chainLp.rangeWidthBps} (total tick span; on-chain bounds ${RANGE_WIDTH_BOUNDS.min}–${RANGE_WIDTH_BOUNDS.max})` },
        { name: "rebalanceDelay", value: `${chainLp.rebalanceDelay} seconds (${i.lpParams.rebalanceDelayHours} h)` },
        { name: "autoCompound", value: chainLp.autoCompound ? "on" : "off" },
        { name: "band", value: `pool price ±${(i.bandToleranceBps / 100).toFixed(2)}% around the live price read just before you sign; the deposit refuses if the price has moved further` },
        { name: "deadline", value: deadlineIso },
      ];

  const viaFactory = !i.accountDeployed;
  const routerFn = hold ? "StrategyRouter.openBorrowOnly" : "StrategyRouter.openLeveragedLp";
  calls.push({
    step: step++,
    kind: "open",
    wallet: "transaction",
    title: viaFactory
      ? hold
        ? "Create your account, move the collateral in, supply it and borrow — one transaction"
        : "Create your account and open the position — one transaction"
      : hold
        ? "Move the collateral in, supply it and borrow — one transaction"
        : "Open the position — one transaction",
    plain: viaFactory
      ? `One transaction that creates your Oilskin account, moves ${amountText} ${asset.symbol} into it, supplies it to ${venueText}, borrows ${usdcText}${hold ? " and keeps the USDC in your account" : ` and puts that USDC to work in ${i.poolLabel ?? "the pool"}`}; if anything along the way fails, the whole thing is undone and nothing is spent but the network fee.`
      : `One transaction that moves ${amountText} ${asset.symbol} into your Oilskin account, supplies it to ${venueText}, borrows ${usdcText}${hold ? " and keeps the USDC in your account" : ` and puts that USDC to work in ${i.poolLabel ?? "the pool"}`}; if anything along the way fails, the whole thing is undone and nothing is spent but the network fee.`,
    to: viaFactory ? (d?.factory ?? null) : account,
    toLabel: viaFactory ? "Oilskin account factory" : `your Oilskin account (${account ? short(account) : "…"})`,
    functionName: viaFactory ? "createAccountAndExec" : "execWithCallback",
    args: [
      ...(viaFactory ? [{ name: "creates", value: `your Oilskin account at ${account ? short(account) : "(predicted address)"} — owner: your wallet, forever` }] : []),
      { name: "then calls", value: `${routerFn} on ${d ? short(d.router) : "the router"} (the only step that gets rights over your account, for the length of this one call)` },
      ...openArgs,
    ],
    note: hold
      ? `${routerFn}: Permit2 pull → venue.supply (onBehalfOf = account) → venue.borrow(USDC), nothing deployed. The venue itself refuses a borrow under the registry's entry health-factor floor, so this cannot open under it. The router's balance of every token it touches is unchanged at exit and it asserts that.`
      : i.poolVenue === "direct"
        ? `${routerFn}: Permit2 pull → venue.supply (onBehalfOf = account) → venue.borrow(USDC) → SlipstreamLpVenue.open (the router resolves the pool id to the direct venue; the venue swaps part of the USDC to the pool's other token through the pool's own swap under a floor derived from your price band, mints a centred range on the position manager, stakes the NFT in the gauge when the Voter says it is alive, and leaves whatever the pool did not take idle in your account) → reverts EntryHfTooLow below the floor. The router's balance of every token it touches is unchanged at exit and it asserts that.`
        : `${routerFn}: Permit2 pull → venue.supply (onBehalfOf = account) → venue.borrow(USDC) → lpVenue.open (USDC single-sided, price band) → reverts EntryHfTooLow below the floor. The router's balance of every token it touches is unchanged at exit and it asserts that.`,
    required: true,
    encodable: abiOk && !!account && (hold || !!i.enginePoolId),
  });

  if (i.keeperProtection && i.keeperAssetVenues && i.keeperAssetVenues.length > 0) {
    const [allow] = buildKeeperAssetPlan({ account, deployment: d, symbol: asset.symbol, asset: asset.address as Address, venues: i.keeperAssetVenues });
    calls.push({ ...allow!, step: step++ });
  }
  if (i.keeperProtection) {
    calls.push(grantCall(step++, d, account, asset, i.deadline, i.enginePoolId, i.existingGrantCovers === true));
  }
  return calls;
}

function grantCall(
  step: number,
  d: Deployment | null,
  account: Address | null,
  asset: (typeof COLLATERAL_ASSETS)[CollateralSymbol],
  nowSeconds: number,
  enginePoolId?: `0x${string}`,
  coveredByLiveGrant = false,
): PlannedCall {
  const keeper = d?.keeper ?? null;
  const expiry = nowSeconds + KEEPER_GRANT_EXPIRY_DAYS * 86_400;
  return {
    step,
    kind: "grant",
    wallet: "transaction",
    title: "Let the Oilskin keeper protect the positions on your account (revocable)",
    plain: coveredByLiveGrant
      ? "Your account's live keeper permission already covers this position: the same single call (StrategyRouter.unwind), every daily budget at least what this position needs, and more than a week left before it lapses. It is not asked for again. If that is no longer true when you sign, you are asked, with budgets re-sized."
      : `You are allowing the Oilskin keeper to make ONE kind of call on your account — StrategyRouter.unwind, which reduces or closes your positions — for ${KEEPER_GRANT_EXPIRY_DAYS} days (until ${utc(expiry)}), and you can revoke it at any time.`,
    to: account,
    toLabel: `your Oilskin account (${account ? short(account) : "…"})`,
    functionName: "grant",
    args: [
      { name: "keeper", value: keeper ? `Oilskin keeper (${short(keeper)})` : "Oilskin keeper (address not configured — step disabled)" },
      { name: "target · selector", value: `StrategyRouter.unwind only (${d ? short(d.router) : "router"} · ${UNWIND_SELECTOR}) — the keeper cannot open, borrow, sweep, claim or call a token directly` },
      { name: "which collateral", value: `${asset.symbol} only — the collateral you open through Oilskin. The router refuses a keeper's unwind that names any asset you have not opened or allowed yourself.` },
      { name: "token limits per day", value: `USDC (repay), ${asset.symbol} and the tokens of every pool your account holds (swap), AERO — sized for your whole loan, not this position alone; any line your current permission holds for another token is kept. These cap DIRECT transfers and approvals the keeper's call tree makes in each token, per day` },
      { name: "what the limits do NOT cap", value: "value the Snuggle engine moves inside that call (the withdrawal of your LP position's tokens when it is closed) — a protocol internal the budget cannot see" },
      { name: "allowCallback", value: "true — required: the router must act back on your account to close and repay. Only you, the owner, can set this." },
      { name: "what it could still do", value: "close your LP positions and repay your loan, within these limits. It cannot withdraw your loan's collateral: the router refuses a keeper's unwind that asks to. A change of lending venue by the registry owner waits two days and is shown on your dashboard; that is a separate risk." },
      {
        name: "period · expiry",
        value: coveredByLiveGrant
          ? "unchanged — your live permission keeps its own budgets and its own expiry"
          : `${KEEPER_GRANT_PERIOD_S / 3600} h budget windows · expires ${utc(expiry)} (${KEEPER_GRANT_EXPIRY_DAYS} days)`,
      },
      { name: "ETH per period", value: "0" },
    ],
    note:
      `account.grant(keeper, Permission{target: router, selector: unwind ${UNWIND_SELECTOR}, maxValuePerPeriod: 0, tokenLimits[], period: ${KEEPER_GRANT_PERIOD_S}, expiry: ${expiry}, allowCallback: true}). ` +
      "Every DIRECT token transfer or approval in the call tree is charged to the budget; the movers the budget cannot parse (Permit2 batch transferFrom, permitTransferFrom, ERC-777 send, ERC-677 transferAndCall, and the NFT movers setApprovalForAll, safeTransferFrom, safeBatchTransferFrom) are refused outright on the keeper path with UnbudgetableSelector. " +
      "Re-granting inside a live period does NOT refill the budget — spend carries forward per token, listed again or not. " +
      `The grant expires on its own; nothing renews it silently. Pool id ${enginePoolId ? short(enginePoolId) : "—"}.`,
    required: !!keeper && !coveredByLiveGrant,
    encodable: !!keeper && !!account && !!d && !d.demo,
  };
}

/** Permit2 typed data the wallet signs (spender = the account). */
export function permitTypedData(token: Address, amount: bigint, spender: Address, nonce: bigint, deadline: bigint) {
  return {
    domain: { name: "Permit2", chainId: CHAIN_ID, verifyingContract: PERMIT2 } as const,
    types: {
      PermitTransferFrom: [
        { name: "permitted", type: "TokenPermissions" },
        { name: "spender", type: "address" },
        { name: "nonce", type: "uint256" },
        { name: "deadline", type: "uint256" },
      ],
      TokenPermissions: [
        { name: "token", type: "address" },
        { name: "amount", type: "uint256" },
      ],
    } as const,
    primaryType: "PermitTransferFrom" as const,
    message: { permitted: { token, amount }, spender, nonce, deadline },
  };
}

export interface PermitSig {
  nonce: bigint;
  deadline: bigint;
  signature: Hex;
}

/**
 * Wrap one router/venue call for the account: `createAccountAndExec` for a
 * first-time user, `execWithCallback` for an existing account. `exec` is a
 * PLAIN call now and would revert NotActivePeripheral inside the router.
 */
function wrapPeripheral(d: Deployment, account: Address, accountDeployed: boolean, target: Address, data: Hex): WriteSpec {
  if (!accountDeployed) {
    const args = [[peripheralCall(target, data)]] as const;
    return { address: d.factory, abi: FACTORY_ABI, functionName: "createAccountAndExec", args, data: encodeFunctionData({ abi: FACTORY_ABI, functionName: "createAccountAndExec", args }) };
  }
  const args = [target, 0n, data] as const;
  return { address: account, abi: ACCOUNT_ABI, functionName: "execWithCallback", args, data: encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "execWithCallback", args }) };
}

/** The wallet transaction for the open step, once the permit is signed and the band quoted. */
export function encodeOpenWrite(i: OpenPlanInput, permit: PermitSig, band: PriceBand): WriteSpec {
  const d = i.deployment;
  if (!d || d.demo) throw new Error("no deployment");
  if (!i.predictedAccount) throw new Error("account address unknown");
  const asset = COLLATERAL_ASSETS[i.collateral];
  const collateralAtomic = toAtomic(i.collateralAmount, asset.decimals);
  const borrowAtomic = openBorrowAtomic(i);
  if (i.strategy === "lp" && i.collateral === "cbZEC") throw new Error("cbZEC opens hold or spot only in stage 1");
  const chainLp = lpParamsToChain(i.lpParams);
  const account = i.predictedAccount;
  const permitTuple = { nonce: permit.nonce, deadline: permit.deadline, signature: permit.signature };

  const data =
    i.strategy === "hold"
      ? encodeFunctionData({
          abi: ROUTER_ABI,
          functionName: "openBorrowOnly",
          args: [
            {
              collateralAsset: asset.address,
              collateralAmount: collateralAtomic,
              permit: permitTuple,
              borrowAmount: borrowAtomic,
              minHealthFactor: openMinHfWad(i),
              deadline: BigInt(i.deadline),
            },
          ],
        })
      : (() => {
          if (!i.enginePoolId) throw new Error("pool required");
          return encodeFunctionData({
            abi: ROUTER_ABI,
            functionName: "openLeveragedLp",
            args: [
              {
                collateralAsset: asset.address,
                collateralAmount: collateralAtomic,
                permit: permitTuple,
                borrowAmount: borrowAtomic,
                minHealthFactor: openMinHfWad(i),
                poolId: i.enginePoolId,
                rangeWidthBps: chainLp.rangeWidthBps,
                rebalanceDelay: chainLp.rebalanceDelay,
                autoCompound: chainLp.autoCompound,
                band: { minSqrtPriceX96: band.minSqrtPriceX96, maxSqrtPriceX96: band.maxSqrtPriceX96 },
                deadline: BigInt(i.deadline),
              },
            ],
          });
        })();

  return wrapPeripheral(d, account, i.accountDeployed, d.router, data);
}

// ---------------------------------------------------------------------------
// Unwind
// ---------------------------------------------------------------------------

export interface UnwindPlanInput {
  account: Address | null;
  positionIds: bigint[];
  collateral: CollateralSymbol;
  deployment: Deployment | null;
  deadline: number;
  bandToleranceBps: number;
  /** The swap quote for the non-USDC leg. null = not quoted yet; the plan is NOT signable until it is. */
  quote: QuotedSwap | null;
  poolLabel?: string;
  /**
   * Set when a venue's health factor disagrees with the prices this app reads (RISKS §8 residual
   * (b), policy 2026-09-10; `VenueHealthRead.priceDisagreement`). A Close withdraws collateral, and
   * collateral does not leave a venue whose price is disputed: the plan is not signable and says
   * why. The owner's raw exec to the venue stays open, as it does for every other refusal.
   */
  withdrawRefusedReason?: string | null;
  /**
   * How many lending venues currently hold this account's collateral (the Aave venue, and after a
   * registry switch possibly a previous one too). Since 2026-09-11 ONE Close returns it from every
   * one of them (`RISKS.md` §8 "two-book Close", option (1)); when it is more than one the plain
   * sentence says so, because the promise "one transaction returns your collateral" is then a
   * claim about two places.
   */
  collateralPlaces?: number;
  /** Which venue holds the position being closed — wording only; the router resolves the ids. */
  positionVenue?: "engine" | "direct";
  /**
   * Direct venue (W3-LOW-5): Aero's early-withdraw penalty if the position is unstaked now — `bps` of
   * the AERO earned so far is forfeited until a Base block. The plan states it before the button; it
   * does not block the Close (the principal is unaffected). `"unread"` (RT-20261127-1): the penalty could not be
   * read, and the plan says so rather than leave the sentence out.
   */
  earlyPenalty?: EarlyPenaltyRead;
  /**
   * FS-2 (2026-11-23): whether this Close takes the collateral back (`withdrawAmount = max`) or leaves it
   * where it is (`0`). Decided by `decideUnwindWithdraw` (execute.ts) from the chain, never from what the
   * page believes: max unless the chain refuses max AND accepts 0. Undefined = true, the old behaviour.
   */
  withdrawCollateral?: boolean;
  /** Why this Close keeps the collateral (the chain's refusal of max, or the price dispute) — shown before the button. */
  withdrawKeptReason?: string | null;
  /** The LP backs no Base loan (no non-cbZEC collateral held): repay 0 and withdraw 0 — the proceeds stay in the account (review of 1b, M3). */
  repayNothing?: boolean;
  /** Set when the page cannot tell which loan this LP's proceeds should repay: not signable, and says why. */
  collateralRefused?: string | null;
}

/**
 * When Aero's early-withdraw window closes, in words: "within about 14 seconds (before Base block
 * 62,668,678)". Aero's Safe may stretch the window to about five hours (Addendum 26 §2), so the unit
 * follows the length.
 */
export function earlyPenaltyWhen(p: EarlyPenalty): string {
  const s = Math.max(1, Math.ceil(p.secondsLeft));
  const about = s < 90 ? `${s} second${s === 1 ? "" : "s"}` : s < 90 * 60 ? `${Math.ceil(s / 60)} minutes` : `${Math.ceil(s / 3600)} hours`;
  return `within about ${about} (before Base block ${p.untilBlock.toLocaleString("en-US")})`;
}

/**
 * RT-20261127-1: Aero's early-withdraw penalty could not be read (the venue refuses to report "none" when it cannot
 * tell), so the review says that instead of leaving the forfeit sentence out.
 */
export const EARLY_PENALTY_UNREAD_SENTENCE =
  "Aero's early-unstake penalty for this position could not be read just now, so closing it may forfeit some or ALL of the AERO it has earned so far to Aero if it was staked recently — Aero's rule, not Oilskin's; your USDC and cbZEC come back in full either way. Wait a minute and reopen this review to see it.";

/** The gap from ZEC/USD over which a cbZEC leg's quote is flagged — item 14's existing 3 % bound (`MAX_QUOTE_DIVERGENCE`), as a warning. */
export const MAX_ZEC_USD_WARN = 0.03;

export function buildUnwindPlan(i: UnwindPlanInput): PlannedCall[] {
  const withdraw = i.withdrawCollateral !== false;
  const asset = COLLATERAL_ASSETS[i.collateral];
  const d = i.deployment;
  // Residual (b) is about collateral LEAVING a venue whose price is disputed; a Close that withdraws
  // nothing is not refused by it.
  const refused = withdraw ? (i.withdrawRefusedReason ?? null) : null;
  const places = i.collateralPlaces ?? 1;
  const twoPlaces =
    places > 1
      ? ` Your ${asset.symbol} sits in ${places} places, because Oilskin changed the lending contract while your position was open; this same transaction returns it from every one of them — nothing is left behind for a second signature.`
      : "";
  const penalty = i.earlyPenalty === "unread"
    ? ` ${EARLY_PENALTY_UNREAD_SENTENCE}`
    : i.earlyPenalty && i.earlyPenalty.bps > 0
      // Seconds matter here: the live window is 70 blocks, about fourteen seconds.
      ? ` Closing ${earlyPenaltyWhen(i.earlyPenalty)} forfeits ${i.earlyPenalty.bps >= 10_000 ? "ALL" : `${(i.earlyPenalty.bps / 100).toFixed(2)}%`} of the AERO this position has earned so far to Aero — Aero's early-unstake rule, not Oilskin's; your USDC and cbZEC come back in full either way.`
      : "";
  const abiOk = ABI_STATUS === "verified" && !!d && !d.demo && !refused;
  const noLoan = i.repayNothing ? " This position backs no loan on Base, so its proceeds stay in your Oilskin account; nothing is repaid or withdrawn." : "";
  const ambiguous = i.collateralRefused ? ` This close cannot be signed here: ${i.collateralRefused}.` : "";
  const q = i.quote;
  const quoteOk = !!q && validateSwapQuote(q).length === 0;
  // W3-LOW-4: the pool price is cross-checked against the Chainlink price Aave uses when Aave has
  // one for the token; for a token it does not list (cbZEC) there is no second opinion, and the
  // plan says so instead of reading as if there were.
  const crossCheckText = q
    ? q.crossCheckDelta !== null
      ? ` — within ${(q.crossCheckDelta * 100).toFixed(2)}% of the Chainlink price Aave uses`
      : typeof q.zecUsdDelta === "number"
        ? q.zecUsdDelta > MAX_ZEC_USD_WARN
          ? ` — WARNING: ${(q.zecUsdDelta * 100).toFixed(1)}% away from Chainlink's ZEC/USD price; ${q.tokenSymbol} may be off its peg or the pool moved. The close is still yours to sign`
          : ` — within ${(q.zecUsdDelta * 100).toFixed(2)}% of Chainlink's ZEC/USD price`
        : ` — no oracle cross-check was possible: no price feed answered for ${q.tokenSymbol}, so the pool's own price is the only one this quote rests on`
    : "";
  const quoteText = q
    ? `1 ${q.tokenSymbol} → ${human(q.quotedOut, BASE_TOKENS.USDC.decimals, 2)} USDC (${q.source === "aave-oracle" ? "Aave oracle price" : "the pool's own live price"}${crossCheckText}), accepted down to ${human(q.minOutForQuotedIn, BASE_TOKENS.USDC.decimals, 2)} USDC per ${q.tokenSymbol} — a ${(q.maxSlippageBps / 100).toFixed(2)}% tolerance`
    : "quoted from the live price just before you sign";
  return [
    {
      step: 1,
      kind: "unwind",
      wallet: "transaction",
      title: withdraw
        ? "Close the position, repay the loan, get your collateral back — one transaction"
        : "Close this position and repay — your collateral stays until your last position closes",
      // The withdrawal lands in the Oilskin account, not the wallet (FLOWS.md §3): the copy used to say "to your wallet".
      plain: withdraw
        ? i.repayNothing
          ? `One transaction that closes ${i.poolLabel ?? "the position"} and turns everything back into USDC at a price floor you can see below; the performance fee is taken only on the rewards it collects.${noLoan}${penalty}`
          : `One transaction that closes ${i.poolLabel ?? "the position"}, turns everything back into USDC at a price floor you can see below (a leftover too small for that floor to price — a few wei of the other token — stays in your account instead of failing the close), repays your loan in full and returns your ${asset.symbol} to your Oilskin account (not your wallet); the performance fee is taken only on the rewards it collects.${twoPlaces}${penalty}${ambiguous}`
        : `One transaction that closes ${i.poolLabel ?? "the position"}, turns everything back into USDC at a price floor you can see below (a leftover too small for that floor to price — a few wei of the other token — stays in your account instead of failing the close) and repays your loan with it: all of it if that covers it, otherwise as much as it does. Your ${asset.symbol} stays where it is, because taking it back in this same transaction would be refused${i.withdrawKeptReason ? ` (${i.withdrawKeptReason})` : ""}. Typically that is because the loan is not fully repaid while another position is still open; the Close that leaves nothing owed can return it. If no other position is open after this one, the dashboard has no button yet to take the collateral back, and the way out is the account's owner-only exec. The performance fee is taken only on the rewards it collects.${penalty}`,
      to: i.account,
      toLabel: `your Oilskin account (${i.account ? short(i.account) : "…"})`,
      functionName: "execWithCallback → StrategyRouter.unwind",
      args: [
        { name: "positions", value: i.positionIds.map((p) => `${i.positionVenue === "direct" ? "Slipstream position" : "engine position"} #${p}`).join(", ") || "none" },
        { name: "collateralAsset", value: `${asset.symbol} (${short(asset.address)})` },
        { name: "band", value: `pool price ±${(i.bandToleranceBps / 100).toFixed(2)}% around the live price read before you sign` },
        { name: "swap quote", value: quoteText },
        {
          name: "swap route",
          value: q
            ? `${i.positionVenue === "direct" ? "the pool's own swap (the verified SwapRouter cannot reach this pool)" : "Aerodrome Slipstream"}, tick spacing ${q.tickSpacing}`
            : "pool tick spacing read at sign time",
        },
        { name: "repayAmount", value: "max (all of your debt, on every lending venue you still owe, the one in most trouble first)" },
        {
          name: "withdrawAmount",
          value: refused
            ? `refused — ${refused}`
            : !withdraw
              ? `0 — nothing is withdrawn: the chain refuses this Close with a withdrawal${i.withdrawKeptReason ? ` (${i.withdrawKeptReason})` : ""} and accepts it without one`
              : `max (all collateral, from ${places > 1 ? `every one of the ${places} venues holding it` : "the venue holding it"}; refused if debt would remain with that venue's health factor below the floor)`,
        },
        { name: "deadline", value: utc(i.deadline) },
      ],
      note:
        `closeMany on ${i.positionVenue === "direct" ? "SlipstreamLpVenue (unstake from the gauge, collect the AERO — fee on it — then decrease, collect and burn the NFT; a refused id is reported in failedCount and left where it is)" : "SnuggleLpVenue"} (ids that refuse are reported in failedCount, at index 0 like anywhere else — never a revert) → swap the non-USDC leg through ${i.positionVenue === "direct" ? "SlipstreamPoolSwapAdapter (the pool's own swap with the callback; a partial fill is refused by name)" : "AerodromeSwapAdapter"}, which enforces amountIn × quotedOut / quotedIn × (10000 − maxSlippageBps) / 10000 on the amount actually received → repay on every lending venue you still owe, the one with the lowest health factor first (a fixed repay against zero debt is a no-op, not a revert; one VenueRepaid per venue) → withdraw from EVERY venue holding your collateral, the registry's current venue first, each gated on that venue's GLOBAL health factor (one VenueWithdrawn per venue; since 2026-09-11 — before, only the first venue was visited). ` +
        "Works on a disabled ASSET; refuses through a disabled VENUE (VenueDisabled) — then the owner's raw exec to the lending venue is the escape. Fee only in SnuggleLpVenue.close, on rewards. A non-USDC leg the quote cannot price (the adapter's floor for it is zero) is kept in the account and reported as DustLegKept rather than reverting the unwind (NI-HIGH-1, 2026-09-12).",
      required: true,
      encodable: abiOk && !!i.account && i.positionIds.length > 0 && quoteOk && !i.collateralRefused,
    },
  ];
}

export function encodeUnwindWrite(i: UnwindPlanInput, band: PriceBand): WriteSpec {
  const d = i.deployment;
  if (!d || d.demo || !i.account) throw new Error("no deployment / account");
  if (i.withdrawRefusedReason && i.withdrawCollateral !== false) throw new Error(`withdraw refused — ${i.withdrawRefusedReason}`);
  if (i.collateralRefused) throw new Error(i.collateralRefused);
  if (!i.quote) throw new Error("the swap must be quoted before an unwind can be encoded");
  const errs = validateSwapQuote(i.quote);
  if (errs.length) throw new Error(errs.join(" "));
  const asset = COLLATERAL_ASSETS[i.collateral];
  const unwind = encodeFunctionData({
    abi: ROUTER_ABI,
    functionName: "unwind",
    args: [
      {
        collateralAsset: asset.address,
        positionIds: i.positionIds,
        band: { minSqrtPriceX96: band.minSqrtPriceX96, maxSqrtPriceX96: band.maxSqrtPriceX96 },
        swap: {
          quotedIn: i.quote.quotedIn,
          quotedOut: i.quote.quotedOut,
          maxSlippageBps: i.quote.maxSlippageBps,
          routeData: i.quote.routeData,
        },
        repayAmount: i.repayNothing ? 0n : maxUint256,
        withdrawAmount: i.repayNothing || i.withdrawCollateral === false ? 0n : maxUint256,
        deadline: BigInt(i.deadline),
      },
    ],
  });
  return wrapPeripheral(d, i.account, true, d.router, unwind);
}

// ---------------------------------------------------------------------------
// Close a borrow-only position (Next up 1b): no LP, so no band, no swap, no quote
// ---------------------------------------------------------------------------

/**
 * The margin a close's top-up adds above the debt it read, so interest accruing before the transaction lands is
 * still repaid in full; anything left over is swept back to the wallet. Founder, 2026-11-28: "0.1 % of the debt".
 */
export const CLOSE_TOPUP_MARGIN_BPS = 10;

export interface HoldCloseInput {
  account: Address | null;
  collateral: CollateralSymbol;
  deployment: Deployment | null;
  /** The lending venue holding it, for the words: "Morpho Blue's cbZEC market", "Aave v3". */
  venueName: string;
  /** USDC the account owes on this asset's venues, exact base units, as read before signing. */
  debtUnits: bigint;
  /** USDC already in the account, base units. */
  accountUsdc: bigint;
  /** Take the collateral back (`withdrawAmount = max`) or leave it (`0`); decided by the chain at the click (`runHoldClose`). */
  withdrawCollateral: boolean;
  withdrawKeptReason?: string | null;
  /** Set when the collateral's price could not be read and the close clears the debt anyway (D18: exits are never gated). */
  priceUnreadNote?: string | null;
  /** Pin or lane warnings for this asset's venue (cbZEC), shown before the button — never a refusal on exit. */
  warnings?: string[];
  deadline: number;
}

/** The USDC to send from the wallet first: what the debt plus the margin needs beyond what the account holds; 0 = no top-up. */
export function holdCloseTopUp(debtUnits: bigint, accountUsdc: bigint): bigint {
  if (debtUnits <= 0n) return 0n;
  const need = (debtUnits * BigInt(10_000 + CLOSE_TOPUP_MARGIN_BPS) + 9_999n) / 10_000n; // rounded up
  return need > accountUsdc ? need - accountUsdc : 0n;
}

/**
 * Up to three steps, each its own wallet prompt (founder, 2026-11-28): (1) USDC from the wallet to the account when
 * it holds less than the debt plus the margin; (2) the close — `StrategyRouter.unwind` with no position ids, which
 * repays from the account's USDC on every venue it owes for this asset and withdraws the collateral when nothing is
 * owed; (3) "move to my wallet" — the router's `sweep`, which pays only the account's owner. The sweep is its own
 * step so that a blocked token transfer (cbZEC is a B20 its issuer can block) never undoes the repay.
 */
export function buildHoldClosePlan(i: HoldCloseInput): PlannedCall[] {
  const asset = COLLATERAL_ASSETS[i.collateral];
  const d = i.deployment;
  const live = ABI_STATUS === "verified" && !!d && !d.demo && !!i.account;
  const topUp = holdCloseTopUp(i.debtUnits, i.accountUsdc);
  const usdc = BASE_TOKENS.USDC;
  const calls: PlannedCall[] = [];
  let step = 1;
  if (topUp > 0n) {
    calls.push({
      step: step++,
      kind: "topup",
      wallet: "transaction",
      title: `Send ${human(topUp, usdc.decimals, 2)} USDC to your Oilskin account`,
      plain: `Your account holds less USDC than you owe. This sends the difference from your wallet, plus ${(CLOSE_TOPUP_MARGIN_BPS / 100).toFixed(1)} % for the interest that accrues before the close lands; whatever is not needed comes back to your wallet in the last step.`,
      to: usdc.address as Address,
      toLabel: "USDC on Base",
      functionName: "USDC.transfer",
      args: [
        { name: "to", value: `your Oilskin account (${i.account ? short(i.account) : "…"})` },
        { name: "amount", value: `${human(topUp, usdc.decimals, 6)} USDC` },
      ],
      note: `debt read ${human(i.debtUnits, usdc.decimals, 6)} USDC; held ${human(i.accountUsdc, usdc.decimals, 6)} USDC; margin ${CLOSE_TOPUP_MARGIN_BPS} bps`,
      required: true,
      encodable: live,
    });
  }
  const priceNote = i.priceUnreadNote ? ` ${i.priceUnreadNote}` : "";
  const warn = (i.warnings ?? []).length ? ` ${(i.warnings ?? []).join(" ")}` : "";
  calls.push({
    step: step++,
    kind: "unwind",
    wallet: "transaction",
    title: i.withdrawCollateral ? `Repay the loan and take your ${asset.symbol} back` : "Repay the loan — your collateral stays for now",
    plain: i.withdrawCollateral
      ? `One transaction that repays your loan on ${i.venueName} from the USDC in your Oilskin account and returns your ${asset.symbol} to that account (the next step moves it to your wallet).${priceNote}${warn}`
      : `One transaction that repays your loan on ${i.venueName} from the USDC in your Oilskin account. Your ${asset.symbol} stays where it is${i.withdrawKeptReason ? ` (${i.withdrawKeptReason})` : ""}.${warn}`,
    to: i.account,
    toLabel: `your Oilskin account (${i.account ? short(i.account) : "…"})`,
    functionName: "execWithCallback → StrategyRouter.unwind",
    args: [
      { name: "positions", value: "none (this loan has no liquidity position)" },
      { name: "collateralAsset", value: `${asset.symbol} (${short(asset.address)})` },
      { name: "repayAmount", value: "max (everything you owe for this collateral, on every venue it was ever on)" },
      { name: "withdrawAmount", value: i.withdrawCollateral ? "max (all of it, once nothing is owed)" : `0${i.withdrawKeptReason ? ` — ${i.withdrawKeptReason}` : ""}` },
      { name: "deadline", value: utc(i.deadline) },
    ],
    note: "StrategyRouter.unwind with positionIds = []: no band or swap is used. Repays only from USDC already in the account (never from the wallet), on every venue owed for this asset; withdraws through each venue holding it. Works on a disabled asset; the owner is never gated.",
    required: true,
    encodable: live,
  });
  calls.push({
    step: step++,
    kind: "sweep",
    wallet: "transaction",
    title: `Move your ${asset.symbol} and any USDC left to your wallet`,
    plain: `Sends everything of ${asset.symbol} and USDC in your Oilskin account to your own wallet — the only place the router can send it. If ${asset.symbol}'s issuer blocks the transfer, this step fails on its own and your repaid loan stays repaid.`,
    to: i.account,
    toLabel: `your Oilskin account (${i.account ? short(i.account) : "…"})`,
    functionName: "execBatch → StrategyRouter.sweep",
    args: [{ name: "tokens", value: `${asset.symbol}, USDC` }],
    note: "StrategyRouter.sweep sends each token's whole balance to IOilskinAccount(account).owner() and nowhere else.",
    required: true,
    encodable: live,
  });
  return calls;
}

/**
 * Which holdings get a borrow-only Close (founder, 2026-11-28: one per collateral asset). With no LP open, every
 * held asset; with LPs open, only cbZEC, which never backs an LP (a cbZEC loan opens as hold or spot) — an LP's
 * collateral is closed with its LP. A held asset on two venues gets one Close: the router repays and withdraws on all.
 */
export function holdClosableAssets(holdings: readonly { symbol: CollateralSymbol; amount: number }[], openLpPositions: number, lpStateUnknown = false): CollateralSymbol[] {
  // An LP list that could not be read is not "no LPs" (review of 1b, M2): only cbZEC, which never backs one.
  const noLp = openLpPositions === 0 && !lpStateUnknown;
  return [...new Set(holdings.filter((h) => h.amount > 0 && (noLp || h.symbol === "cbZEC")).map((h) => h.symbol))];
}

/**
 * Which collateral an LP Close repays and withdraws (review of 1b, M3). A cbZEC loan never backs an LP, so cbZEC is
 * never named. Among the other holdings: none → the LP backs no Base loan (a cross-chain LP), so the Close repays and
 * withdraws nothing; one venue set → that asset (a shared venue's debt is repaid whole anyway); assets on DIFFERENT
 * venues → ambiguous, refused with a reason rather than repaying the wrong loan.
 */
export function lpCloseCollateral(holdings: readonly { symbol: CollateralSymbol; venue: string | null }[]): { collateral: CollateralSymbol | null; refused: string | null } {
  const backing = holdings.filter((h) => h.symbol !== "cbZEC");
  if (backing.length === 0) return { collateral: null, refused: null };
  const venues = new Set(backing.map((h) => (h.venue ?? "aave").toLowerCase()));
  if (venues.size > 1) {
    return { collateral: null, refused: `this account holds ${[...new Set(backing.map((h) => h.symbol))].join(" and ")} on different lending venues, so this page cannot tell which loan this position's proceeds should repay` };
  }
  return { collateral: backing[0]!.symbol, refused: null };
}

/** The three wallet transactions, in order, matching `buildHoldClosePlan`'s steps. */
export function encodeHoldCloseWrites(i: HoldCloseInput): { step: number; kind: "topup" | "unwind" | "sweep"; spec: WriteSpec }[] {
  const d = i.deployment;
  if (!d || d.demo || !i.account) throw new Error("no deployment / account");
  const asset = COLLATERAL_ASSETS[i.collateral];
  const out: { step: number; kind: "topup" | "unwind" | "sweep"; spec: WriteSpec }[] = [];
  let step = 1;
  const topUp = holdCloseTopUp(i.debtUnits, i.accountUsdc);
  if (topUp > 0n) {
    const args = [i.account, topUp] as const;
    out.push({ step: step++, kind: "topup", spec: { address: BASE_TOKENS.USDC.address as Address, abi: ERC20_ABI, functionName: "transfer", args, data: encodeFunctionData({ abi: ERC20_ABI, functionName: "transfer", args }) } });
  }
  const unwind = encodeFunctionData({
    abi: ROUTER_ABI,
    functionName: "unwind",
    args: [
      {
        collateralAsset: asset.address,
        positionIds: [],
        band: { minSqrtPriceX96: 0n, maxSqrtPriceX96: 0n },
        swap: { quotedIn: 0n, quotedOut: 0n, maxSlippageBps: 0, routeData: "0x" },
        repayAmount: maxUint256,
        withdrawAmount: i.withdrawCollateral ? maxUint256 : 0n,
        deadline: BigInt(i.deadline),
      },
    ],
  });
  out.push({ step: step++, kind: "unwind", spec: wrapPeripheral(d, i.account, true, d.router, unwind) });
  const sweep = encodeFunctionData({ abi: ROUTER_ABI, functionName: "sweep", args: [[asset.address, BASE_TOKENS.USDC.address as Address]] });
  const args = [[peripheralCall(d.router, sweep)]] as const;
  out.push({ step: step++, kind: "sweep", spec: { address: i.account, abi: ACCOUNT_ABI, functionName: "execBatch", args, data: encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "execBatch", args }) } });
  return out;
}

// ---------------------------------------------------------------------------
// Claim (rewards → account → wallet)
// ---------------------------------------------------------------------------

export interface ClaimPlanInput {
  account: Address | null;
  positionIds: bigint[];
  /** Tokens to sweep to the wallet after the claim (AERO + the pool's tokens). */
  sweepTokens: { symbol: string; address: Address }[];
  deployment: Deployment | null;
  deadline: number;
  bandToleranceBps: number;
  poolLabel?: string;
  /** Which venue holds the ids: the claim is encoded against THAT venue (the router is not involved). */
  venue?: "engine" | "direct";
}

/** The venue a claim targets; null when the deployment has no such venue. */
export function claimVenueAddress(d: Deployment, venue: ClaimPlanInput["venue"]): Address | null {
  return venue === "direct" ? d.lpVenueDirect : d.lpVenue;
}

export function buildClaimPlan(i: ClaimPlanInput): PlannedCall[] {
  const d = i.deployment;
  const direct = i.venue === "direct";
  const abiOk = ABI_STATUS === "verified" && !!d && !d.demo && (!direct || !!d.lpVenueDirect);
  return [
    {
      step: 1,
      kind: "claim",
      wallet: "transaction",
      title: "Collect your rewards and send them to your wallet — one transaction",
      plain: `One transaction that collects the AERO rewards ${i.poolLabel ? `from ${i.poolLabel} ` : ""}into your Oilskin account (the performance fee comes off here) and then moves them to your wallet.`,
      to: i.account,
      toLabel: `your Oilskin account (${i.account ? short(i.account) : "…"})`,
      functionName: `execBatch → ${direct ? "SlipstreamLpVenue" : "SnuggleLpVenue"}.claim, StrategyRouter.sweep`,
      args: [
        { name: "positions", value: i.positionIds.map((p) => `${direct ? "Slipstream position" : "engine position"} #${p}`).join(", ") || "none" },
        {
          name: "band",
          value: direct
            ? `pool price ±${(i.bandToleranceBps / 100).toFixed(2)}% — a direct claim swaps nothing (the gauge pays the AERO, the position manager pays any trading fees); the venue still checks the price sits inside this window, as every venue call does`
            : `pool price ±${(i.bandToleranceBps / 100).toFixed(2)}% — your positions auto-compound, so a harvest can swap inside the engine; this bounds the price it may do that at`,
        },
        { name: "deadline", value: utc(i.deadline) },
        { name: "sweep to wallet", value: i.sweepTokens.map((t) => `${t.symbol} (${short(t.address)})`).join(", ") || "—" },
      ],
      note:
        "claim(ids, band, deadline) pays the account net of the performance fee (one pool per call) and REPORTS ids it could not claim in `failed` instead of reverting; sweep(tokens) moves whole balances to account.owner(). Both calls carry callback: true — the venue and the router act back on your account; nothing else in the batch does.",
      required: true,
      encodable: abiOk && !!i.account && i.positionIds.length > 0,
    },
  ];
}

export function encodeClaimWrite(i: ClaimPlanInput, band: PriceBand): WriteSpec {
  const d = i.deployment;
  if (!d || d.demo || !i.account) throw new Error("no deployment / account");
  const venueAddr = claimVenueAddress(d, i.venue);
  if (!venueAddr) throw new Error("this deployment has no direct Slipstream venue — the claim cannot be encoded");
  // The two venues share the ILpVenue `claim` signature; the target decides which one collects.
  const claim = encodeFunctionData({
    abi: LP_VENUE_ABI,
    functionName: "claim",
    args: [i.positionIds, { minSqrtPriceX96: band.minSqrtPriceX96, maxSqrtPriceX96: band.maxSqrtPriceX96 }, BigInt(i.deadline)],
  });
  const sweep = encodeFunctionData({ abi: ROUTER_ABI, functionName: "sweep", args: [i.sweepTokens.map((t) => t.address)] });
  const inner: AccountCall[] = [peripheralCall(venueAddr, claim), peripheralCall(d.router, sweep)];
  const args = [inner] as const;
  return { address: i.account, abi: ACCOUNT_ABI, functionName: "execBatch", args, data: encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "execBatch", args }) };
}

// ---------------------------------------------------------------------------
// Keeper protection grant
// ---------------------------------------------------------------------------

export interface GrantPlanInput {
  account: Address;
  deployment: Deployment;
  /** Per-day token budgets, base units. Every line must be > 0 — the chain refuses a 0 line. */
  tokenLimits: { token: Address; amountPerPeriod: bigint }[];
  nowSeconds: number;
}

/** The grant on its own, for renewing or first-granting from the dashboard. */
export function buildGrantPlan(i: { deployment: Deployment | null; account: Address | null; collateral: CollateralSymbol; nowSeconds: number; enginePoolId?: `0x${string}` }): PlannedCall[] {
  return [grantCall(1, i.deployment, i.account, COLLATERAL_ASSETS[i.collateral], i.nowSeconds, i.enginePoolId)];
}

/** The kill switch, as a planned call so it gets the same one-sentence treatment. */
export function buildRevokeAllPlan(i: { account: Address | null; deployment: Deployment | null }): PlannedCall[] {
  const d = i.deployment;
  return [
    {
      step: 1,
      kind: "revoke",
      wallet: "transaction",
      title: "Take back every permission you have given (including the keeper's)",
      plain: "One transaction that cancels every permission on your Oilskin account at once — after it confirms, nobody but your own wallet can make your account do anything.",
      to: i.account,
      toLabel: `your Oilskin account (${i.account ? short(i.account) : "…"})`,
      functionName: "revokeAll",
      args: [
        { name: "affects", value: `every keeper permission on this account${d?.keeper ? `, including the Oilskin keeper (${short(d.keeper)})` : ""}` },
        { name: "what stops", value: "the keeper can no longer repay, de-risk or close for you — if your health factor falls, nobody acts but you" },
      ],
      note: "account.revokeAll() bumps the grant epoch, so every existing grant becomes unusable in one transaction. Granting again later is a fresh permission with a fresh budget and a fresh expiry.",
      required: true,
      encodable: !!i.account && !!d && !d.demo,
    },
  ];
}

export function grantExpiry(nowSeconds: number): number {
  return nowSeconds + KEEPER_GRANT_EXPIRY_DAYS * 86_400;
}

export function encodeGrantWrite(i: GrantPlanInput): WriteSpec {
  if (!i.deployment.keeper) throw new Error("keeper not configured");
  // Next up 153: `account.grant` replaces every line, so a grant with none deletes every budget the keeper holds
  // (taking the keeper's permission back is `revokeAll`, its own step). Refused for every caller.
  if (i.tokenLimits.length === 0) throw new Error("the keeper permission has no token budgets — signing it would delete every budget the keeper holds.");
  // The chain refuses a TokenLimit with amountPerPeriod == 0 (it read as "listed"
  // and behaved as "not budgeted") and refuses duplicates. Fail here, loudly.
  const seen = new Set<string>();
  for (const l of i.tokenLimits) {
    if (l.amountPerPeriod <= 0n) throw new Error(`token budget for ${l.token} is zero — the chain refuses that line (InvalidPermission)`);
    const k = l.token.toLowerCase();
    if (seen.has(k)) throw new Error(`duplicate token budget for ${l.token} — the chain refuses duplicates (InvalidPermission)`);
    seen.add(k);
  }
  const args = [
    i.deployment.keeper,
    {
      target: i.deployment.router,
      selector: UNWIND_SELECTOR,
      maxValuePerPeriod: 0n,
      tokenLimits: i.tokenLimits,
      period: KEEPER_GRANT_PERIOD_S,
      expiry: grantExpiry(i.nowSeconds),
      // Required: the router calls back into the account to close, repay and
      // withdraw. Without it every keeper dispatch reverts NotActivePeripheral
      // inside the router — the keeper would broadcast nothing while the
      // position rode to liquidation. Only the OWNER can set this.
      allowCallback: true,
    },
  ] as const;
  return { address: i.account, abi: ACCOUNT_ABI, functionName: "grant", args, data: encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "grant", args }) };
}

/**
 * Next up 44 (RT-20261124-7): allow the keeper to act on `symbol` again, bound to the lending contracts shown. After the
 * registry changes a collateral's contracts the router refuses the keeper on it until the owner signs this, having read
 * every contract the keeper's repay would run.
 */
export function buildKeeperAssetPlan(i: { account: Address | null; deployment: Deployment | null; symbol: string; asset: Address; venues: readonly Address[]; since?: KeeperListSince }): PlannedCall[] {
  const d = i.deployment;
  // Next up 151: which of these arrived since the owner last allowed the keeper (the dashboard's re-allow passes it).
  const fresh = i.since?.kind === "known" ? new Set(i.since.fresh.map((v) => v.toLowerCase())) : null;
  const sinceSentence = !i.since
    ? ""
    : i.since.kind === "never"
      ? ` The keeper is not allowed on ${i.symbol} now, so read every contract listed.`
      : i.since.kind === "known"
        ? i.since.fresh.length === 0
          ? " None of them is new since the keeper was last allowed."
          : ` New since the keeper was last allowed: ${i.since.fresh.join(", ")}.`
        : ` Which of them is new since the keeper was last allowed could not be checked (${i.since.reason}), so read every one.`;
  return [
    {
      step: 1,
      kind: "keeper-asset",
      wallet: "transaction",
      title: `Keep the keeper on ${i.symbol} under these lending contracts`,
      plain: `One transaction that lets the keeper repay, de-risk or close through your ${i.symbol}, running only ${i.venues.length === 1 ? "this lending contract" : `these ${i.venues.length} lending contracts`}: ${i.venues.join(", ")}.${sinceSentence} Before you allow it: a lending contract can move your account's other collateral when the keeper repays through it, so allow only contracts you recognise. If you do not, do not allow it — the keeper then does not act through ${i.symbol}. If the registry changes the list again, the keeper stops until you allow it again.`,
      to: i.account,
      toLabel: `your Oilskin account (${i.account ? short(i.account) : "…"}), calling the Oilskin router`,
      functionName: "exec → setKeeperAsset",
      args: [
        { name: "collateral", value: `${i.symbol} (${short(i.asset)})` },
        ...i.venues.map((v, n) => ({ name: n === 0 ? "current lending contract" : `previous lending contract ${n}`, value: fresh?.has(v.toLowerCase()) ? `${v} (new since the keeper was last allowed)` : v })),
        ...(i.venues.length > 0 ? [{ name: "list fingerprint (inside the data your wallet shows)", value: keeperVenuesHash(i.venues) }] : []),
      ],
      note: "router.setKeeperAsset(asset, fingerprint): the long number is a fingerprint of exactly the lending contracts listed, in this order. The router refuses it (KeeperVenuesChanged) if the list changed before your transaction lands, so the keeper is only ever allowed under the list you read; a keeper's unwind on this collateral is refused whenever the registry's list differs from it.",
      required: true,
      encodable: !!i.account && !!d && !d.demo && i.venues.length > 0,
    },
  ];
}

/**
 * Next up 149: keccak256(abi.encode(address[])) of an exit-venue list — the router's `keeperVenuesHash`, what
 * `setKeeperAsset` must be handed for the list the owner read (current venue first, then each previous one).
 */
export function keeperVenuesHash(venues: readonly Address[]): Hex {
  return keccak256(encodeAbiParameters([{ type: "address[]" }], [venues.map((v) => v.toLowerCase() as Address)]));
}

/**
 * account.exec(router, 0, setKeeperAsset(asset, keeperVenuesHash(shown))) — Next up 44, bound on chain to the list
 * shown by Next up 149: the router refuses it if the list changed before it lands.
 */
export function encodeKeeperAssetWrite(account: Address, router: Address, asset: Address, shown: readonly Address[]): WriteSpec {
  if (shown.length === 0) throw new Error("no lending contract was shown, so there is no list to allow the keeper under");
  const inner = encodeFunctionData({ abi: ROUTER_ABI, functionName: "setKeeperAsset", args: [asset, keeperVenuesHash(shown)] });
  const args = [router, 0n, inner] as const;
  return { address: account, abi: ACCOUNT_ABI, functionName: "exec", args, data: encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "exec", args }) };
}

/** account.revokeAll() — the one-button kill switch shown beside the grant. */
export function encodeRevokeAllWrite(account: Address): WriteSpec {
  const args = [] as const;
  return { address: account, abi: ACCOUNT_ABI, functionName: "revokeAll", args, data: encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "revokeAll", args }) };
}

export function planIsSignable(calls: PlannedCall[]): boolean {
  return calls.filter((c) => c.required).every((c) => c.encodable);
}

export function deadlineFromNow(nowMs = Date.now(), minutes = DEADLINE_MINUTES): number {
  return Math.floor(nowMs / 1000) + minutes * 60;
}

/** Synthetic addresses for demo mode — obviously fake, never signable. */
/** D26: what the site says while new liquidity positions are closed and the owner gave no reason code it knows. */
export const LP_ENTRIES_CLOSED_DEFAULT =
  "New liquidity positions are closed by the registry owner; holding, spot, closing and every exit are unaffected.";

/**
 * The site's own sentence for each reason code the registry owner may set (`CollateralRegistry.lpEntriesReason`;
 * index = code, 0 = none). RT-20261129-8: the registry used to carry a free-text note the site showed at once, with no
 * timelock, so a compromised owner key or a lying read RPC could put "send your USDC to 0x…" on the page; now only
 * these fixed words can appear, and any other code reads as no reason.
 */
export const LP_ENTRIES_REASONS: readonly string[] = [
  "",
  "the pools' rewards stopped paying",
  "a protocol the positions use is paused",
  "the pools are under review",
];

export function lpEntriesClosedLine(reason: number): string {
  const r = Number.isInteger(reason) && reason > 0 && reason < LP_ENTRIES_REASONS.length ? LP_ENTRIES_REASONS[reason] : "";
  return r ? `New liquidity positions are closed by the registry owner: ${r}. Holding, spot, closing and every exit are unaffected.` : LP_ENTRIES_CLOSED_DEFAULT;
}

export const DEMO_DEPLOYMENT: Deployment = {
  factory: "0x3333333333333333333333333333333333333333",
  router: "0x4444444444444444444444444444444444444444",
  registry: "0x5555555555555555555555555555555555555555",
  lpVenue: "0x6666666666666666666666666666666666666666",
  lpVenueDirect: null,
  aaveVenue: "0x7777777777777777777777777777777777777777",
  swapAdapter: "0x0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a",
  engine: "0x8888888888888888888888888888888888888888",
  keeper: "0x9999999999999999999999999999999999999999",
  unsupportedVenues: [],
  registryEnabled: {},
  entryHfFloor: ENTRY_HF_FLOOR,
  lpEntriesClosed: false,
  lpEntriesReason: 0,
  demo: true,
};
