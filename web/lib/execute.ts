/**
 * Execution of a plan, step by step, against a tiny wallet/chain interface
 * (so it can be unit-tested with fakes). Guards for a first-time user run
 * BEFORE every wallet prompt:
 *   • wrong network → refuse (the page already blocks, this is the backstop);
 *   • gas: estimate + balance check, revert reason surfaced in plain words;
 *   • the open step is only built after the permit is signed and the price
 *     band is quoted from the pool's live sqrtPrice at that moment;
 *   • an unwind is only built after a REAL swap quote is fetched and the
 *     enforced floor is read back from the swap adapter. There is no
 *     degradation path: a missing quote is a refusal with a sentence, never a
 *     smaller number (the old `swapMinOut: … : 1n` fallback is gone, and the
 *     chain cannot express it any more either);
 *   • every submitted hash is reported immediately so the page can persist it
 *     (closing the tab does not stop a submitted transaction).
 * Demo mode never reaches this file: SignStep simulates instead.
 */
import type { Address, Hex } from "viem";
import { LP_VENUE_ABI } from "./abi/oilskin";
import { AAVE_ORACLE_ABI, ERC20_ABI, POOL_DATA_PROVIDER_ABI } from "./abi/aave";
import { AERO_DEX, COLLATERAL_ASSETS, poolByLpPoolId, type CuratedPool, type TokenSymbol } from "@zyo/shared";
import { AAVE_V3, BASE_TOKENS, CHAIN, CHAIN_ID, PERMIT2 } from "./chain";
import { assessGas, shortenRevert, type GasAssessment, type GasClient } from "./gas";
import {
  encodeClaimWrite,
  encodeGrantWrite,
  encodeHoldCloseWrites,
  holdCloseTopUp,
  lpEntriesClosedLine,
  type HoldCloseInput,
  encodeOpenWrite,
  openBorrowAtomic,
  openMinHfWad,
  encodeRevokeAllWrite,
  encodeKeeperAssetWrite,
  encodeUnwindWrite,
  permitTypedData,
  type ClaimPlanInput,
  type Deployment,
  type OpenPlanInput,
  type PermitSig,
  type PlannedCall,
  type QuotedSwap,
  type UnwindPlanInput,
  type WriteSpec,
  UNWIND_SELECTOR,
} from "./plan";
import { MAX_QUOTE_DIVERGENCE, poolPriceToken0InToken1, QuoteRefused, quoteUnwindSwap } from "./quote";
import { canSignWithView, MAX_PRICE_DISAGREEMENT_BPS } from "./solana/sign-gate";
import type { SolanaBorrowView } from "./solana/yield";
import { readExitVenues, readKeeperGrant, readPendingListChange, readLpEntries, safeMulticall, type AccountRead, type MarketRead, type ReadClient } from "./reads";
import { grantCoversOpen, mergeGrantLines, sizingBasisOf, sizingChanged, type KeeperGrantRead, type SizingBasis } from "./keeper";
import { AERODROME_CLPOOL_ABI } from "./abi/oilskin";
import { bandFromSqrtPrice, priceFromSqrtPriceX96, type PriceBand } from "./tickmath";
import { toAtomic } from "./math";
import { entryRefusal, readEntryCheck } from "./entryGuard";
import { COLLATERAL_REGISTRY_ABI } from "./abi/oilskin";
import { cbZecBorrowAtomic, cbZecOpenProblems, cbZecOracleUsd, readCbZecLane, readCbZecPinnedOraclePrice } from "./cbzec";
import type { CbzecPins } from "./env";
import type { B20ProbeVerdict } from "@zyo/shared";
import { clearOpenSent, markOpenLanded, markOpenSent, sentOpenOf } from "./inflight";

export interface WalletLike {
  chainId: number | undefined;
  writeContract: (spec: WriteSpec) => Promise<Hex>;
  signTypedData: (td: ReturnType<typeof permitTypedData>) => Promise<Hex>;
  /**
   * `replaced` (Next up 152): viem resolves a transaction the wallet replaced at the same nonce with the REPLACEMENT's
   * receipt and says so only through `onReplaced` — read it with `waitForOwnReceipt`.
   */
  waitForReceipt: (hash: Hex) => Promise<{ status: "success" | "reverted"; replaced?: ReplacementReason }>;
}

/** viem's `ReplacementReason`: "repriced" = the same call with a new fee (it ran); "cancelled" / "replaced" = it did not. */
export type ReplacementReason = "cancelled" | "replaced" | "repriced";

/**
 * Next up 152: viem's waitForTransactionReceipt (2.56.3) with its `onReplaced` reason kept. Without it a wallet "cancel"
 * (a 0-value self-send, which succeeds) reads as the sent transaction succeeding. viem can only tell when it saw the
 * original pending at least once; otherwise its wait times out, which the flows already treat as "not read".
 */
export async function waitForOwnReceipt(
  client: { waitForTransactionReceipt: (a: { hash: Hex; onReplaced?: (r: { reason: ReplacementReason }) => void }) => Promise<{ status: "success" | "reverted" }> },
  hash: Hex,
): Promise<{ status: "success" | "reverted"; replaced?: ReplacementReason }> {
  let replaced: ReplacementReason | undefined;
  const rc = await client.waitForTransactionReceipt({ hash, onReplaced: (r) => void (replaced = r.reason) });
  return replaced ? { status: rc.status, replaced } : { status: rc.status };
}

/**
 * Next up 152: the node answered that it has no receipt for the hash (viem's TransactionReceiptNotFoundError, found by
 * name along the cause chain, as `isExecutionRevert` does). A transport failure (a 429, a timeout, an HTTP error) is not
 * this, and neither is a message that merely reads like it.
 */
export function isReceiptNotFound(e: unknown): boolean {
  for (let cur = e as { name?: string; cause?: unknown } | undefined, i = 0; cur && i < 8; cur = cur.cause as typeof cur, i++) {
    if (cur.name === "TransactionReceiptNotFoundError") return true;
  }
  return false;
}

export type StepEvent =
  | { type: "gas"; step: number; gas: GasAssessment }
  | { type: "blocked"; step: number; reason: string }
  | { type: "signing"; step: number }
  | { type: "submitted"; step: number; hash: Hex }
  | { type: "quoted"; step: number; quote: QuotedSwap }
  | { type: "done"; step: number; hash?: Hex }
  /** A planned step the chain showed was not needed at sign time (reduction 1: the Permit2 allowance already covers it). */
  | { type: "skipped"; step: number }
  /** `notRun` (review of Next up 152): the wallet cancelled or replaced it at its nonce — it never ran. */
  | { type: "failed"; step: number; error: string; notRun?: "cancelled" | "replaced" }
  /**
   * Next up 46 (RT-20261126-7): the open was SENT (its hash is known) but its result could not be read. The flow ends
   * here: nothing is signed again, the owner is told to check Positions.
   */
  | { type: "unconfirmed"; step: number; hash: Hex; reason: string; grantLeft: boolean };

/** What runOpen returns: the account, and — when the open was sent but its result could not be read — that hash. */
export type OpenResult = { account: Address; unconfirmed?: { step: number; hash: Hex } } | null;

export type Emit = (e: StepEvent) => void;

export interface RunContext {
  wallet: WalletLike;
  read: ReadClient;
  gas: GasClient;
  owner: Address;
  ethPriceUsd: number | null;
  /** Wallet ETH balance reader is inside GasClient; this is the chain's current time source for deadlines. */
  nowSeconds: () => number;
  /**
   * The cbZEC lane's sign-time re-check (MASTER-PLAN Next up 1): this build's cbZEC pins, and the B20 probes for
   * this open (wallet and account). Required for a cbZEC open; with pins set, every open first refuses a lane whose
   * venue answers with another Morpho, registry or loan token (`suspect`).
   */
  cbZec?: { pins: CbzecPins; probeB20: () => Promise<B20ProbeVerdict[]> };
}

/**
 * Before any prompt (MASTER-PLAN Next up 1): the cbZEC lane read again, the registry switch read again, the B20
 * probes run again, and the borrow checked against the FRESH market — the deployment is cached for minutes and the
 * review's reads for one. Null = go ahead; a string = refuse with it. For cbBTC / WETH it only refuses a suspect lane.
 */
export async function cbZecSignTimeRefusal(ctx: RunContext, input: OpenPlanInput, d: Deployment): Promise<string | null> {
  const isCbZec = input.collateral === "cbZEC";
  if (!ctx.cbZec) return isCbZec ? "This site cannot check Oilskin's cbZEC lending venue, so a cbZEC loan cannot be opened here." : null;
  if (!isCbZec && ctx.cbZec.pins.status !== "pinned") return null;
  const lane = await readCbZecLane(ctx.read, { registry: d.registry, pins: ctx.cbZec.pins, account: input.predictedAccount });
  if (lane.status === "shut" && lane.suspect) return lane.reason;
  if (!isCbZec) return null;
  if (input.borrowAtomic === undefined) return "This cbZEC loan was not sized in base units, so it is not opened. Go back to Review.";
  let enabled: unknown = false;
  try {
    enabled = await ctx.read.readContract({ address: d.registry, abi: COLLATERAL_REGISTRY_ABI, functionName: "isEnabled", args: [BASE_TOKENS.cbZEC.address] });
  } catch {
    enabled = false;
  }
  let b20: B20ProbeVerdict[] = [];
  try {
    b20 = await ctx.cbZec.probeB20();
  } catch {
    b20 = [];
  }
  const problems = cbZecOpenProblems({ lane, registryEnabled: enabled === true, b20, strategy: input.strategy });
  if (lane.status === "open") {
    if (d.entryHfFloorWad === undefined) {
      problems.push("The registry's entry floor was not read exactly, so a cbZEC borrow cannot be checked.");
    } else {
      // The most the FRESH market allows at the floor, with answer b's margin: the reviewed borrow must still fit.
      const fresh = cbZecBorrowAtomic({
        depositAtomic: toAtomic(input.collateralAmount, BASE_TOKENS.cbZEC.decimals),
        targetHfWad: d.entryHfFloorWad,
        floorWad: d.entryHfFloorWad,
        oraclePrice1e36: lane.oraclePrice1e36,
        lltvWad: lane.lltvWad,
        totalBorrowAssets: lane.totalBorrowAssets,
        totalBorrowShares: lane.totalBorrowShares,
        // The floor's limit only: free liquidity is checked against the REVIEWED borrow below (review of b9c207c, G1).
        liquidityAtomic: 2n ** 256n - 1n,
        borrowShares: lane.borrowShares,
        collateralAtomic: lane.collateralAtomic,
        healthFactorWad: lane.healthFactorWad,
      });
      if (!fresh.ok) problems.push(fresh.reason);
      else if (input.borrowAtomic > lane.liquidityAtomic) {
        problems.push(`The Morpho cbZEC/USDC market cannot fund this borrow right now: it has ${(Number(lane.liquidityAtomic) / 1e6).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USDC free to lend and this position would borrow ${(Number(input.borrowAtomic) / 1e6).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}.`);
      } else if (input.borrowAtomic > fresh.borrowAtomic) {
        problems.push(`cbZEC's price or the Morpho market has moved since you reviewed this loan: at most ${(Number(fresh.borrowAtomic) / 1e6).toFixed(2)} USDC can be borrowed now, under the ${(Number(input.borrowAtomic) / 1e6).toFixed(2)} you reviewed. Go back to Review to see the new numbers.`);
      }
    }
  }
  return problems.length ? `Nothing was signed: ${problems.join(" ")}` : null;
}

function randomNonce(): bigint {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return BigInt("0x" + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(""));
}

/** One write behind the chain check and the gas check. Exported for Door 1's Base send (`lib/exit.ts`, Next up 20). */
export async function guardedWrite(ctx: RunContext, step: number, spec: WriteSpec, emit: Emit): Promise<Hex | null> {
  if (ctx.wallet.chainId !== CHAIN_ID) {
    emit({ type: "blocked", step, reason: `Your wallet is on chain ${ctx.wallet.chainId ?? "?"}; switch it to Base (${CHAIN_ID}) first.` });
    return null;
  }
  let gas: GasAssessment;
  try {
    const [units, price, balance] = await Promise.all([
      ctx.gas.estimateGas({ account: ctx.owner, to: spec.address, data: spec.data }),
      ctx.gas.getGasPrice(),
      ctx.gas.getBalance({ address: ctx.owner }),
    ]);
    gas = assessGas(units, price, balance, ctx.ethPriceUsd);
  } catch (e) {
    emit({ type: "blocked", step, reason: `The network says this transaction would fail, so the wallet was not asked: ${shortenRevert((e as Error).message ?? String(e))}` });
    return null;
  }
  emit({ type: "gas", step, gas });
  if (!gas.ok) {
    emit({ type: "blocked", step, reason: gas.plain });
    return null;
  }
  emit({ type: "signing", step });
  const hash = await ctx.wallet.writeContract(spec);
  emit({ type: "submitted", step, hash });
  const r = await ctx.wallet.waitForReceipt(hash);
  if (r.replaced === "cancelled" || r.replaced === "replaced") {
    // Next up 152: the receipt viem handed back is the replacement's — this transaction never ran.
    emit({ type: "failed", step, notRun: r.replaced, error: `Your wallet ${r.replaced} this transaction before it ran, so it did nothing. Another transaction from your wallet took its place (it paid its own network fee).` });
    return null;
  }
  if (r.status !== "success") {
    emit({ type: "failed", step, error: "The transaction was mined but reverted — nothing was changed; the network fee was spent." });
    return null;
  }
  emit({ type: "done", step, hash });
  return hash;
}

/**
 * The LP venue a pool's band is quoted from and a claim is sent to: the engine venue, or the
 * direct Slipstream venue for a pool held there (2026-09-11). A deployment without a direct venue
 * refuses by name rather than quoting the wrong contract.
 */
export function lpVenueFor(d: Deployment, venue: "engine" | "direct" | undefined): Address {
  if (venue === "direct") {
    if (!d.lpVenueDirect) throw new Error("this deployment has no direct Slipstream venue, so a position there cannot be quoted or acted on here");
    return d.lpVenueDirect;
  }
  return d.lpVenue;
}

/**
 * Quote the deposit/close/claim band from the pool's live sqrtPrice, read through its venue. The pool must be a
 * curated one (Next up 14), and the centre — the read RPC's answer — must sit within MAX_QUOTE_DIVERGENCE of the
 * Aave oracle wherever both legs have an oracle price (`requireBandCentreNearOracle`).
 */
export async function quoteBand(read: ReadClient, lpVenue: Address, enginePoolId: `0x${string}`, toleranceBps: number): Promise<PriceBand> {
  const pool = poolByLpPoolId(enginePoolId);
  if (!pool) throw new Error("This pool is not on Oilskin's list, so the app will not quote a price band for it. Nothing was signed.");
  const sqrtP = (await read.readContract({ address: lpVenue, abi: LP_VENUE_ABI, functionName: "poolSqrtPriceX96", args: [enginePoolId] })) as bigint;
  if (typeof sqrtP !== "bigint" || sqrtP <= 0n) throw new Error("pool price unreadable — refusing to quote a band");
  await requireBandCentreNearOracle(read, pool, sqrtP);
  return bandFromSqrtPrice(sqrtP, toleranceBps);
}

/**
 * Next up 14. The band the owner signs is centred on the pool price the read RPC reported. Where BOTH legs are Aave
 * reserves on this chain (cbBTC, WETH, USDC), the centre must be within MAX_QUOTE_DIVERGENCE (3 %, the quote's own
 * bound) of the oracle's ratio. What this does and does not catch, stated plainly: it catches a pool moved on chain
 * while the RPC is honest, and an RPC that lies about the pool but not the oracle. It does NOT catch an RPC that
 * lies about both consistently — the oracle is read over the same RPC — nor one that simply makes the oracle read fail:
 * an unreadable oracle (or a 0 price) is skipped, as the quote's own cross-check skips, so a transient failure cannot
 * stall the owner's own Close. An oracle read the wallet's RPC cannot answer (on chain, or over an independent pinned
 * RPC) is the queued follow-up that closes both. A pair with a leg Aave does not price (cbZEC, AERO) is not bounded.
 */
async function requireBandCentreNearOracle(read: ReadClient, pool: CuratedPool, sqrtP: bigint): Promise<void> {
  const tokens = BASE_TOKENS as Readonly<Record<string, { address: Address; decimals: number } | undefined>>;
  const t0 = tokens[pool.token0];
  const t1 = tokens[pool.token1];
  const aave = CHAIN.aaveReserves as readonly string[];
  if (!t0 || !t1 || !aave.includes(pool.token0) || !aave.includes(pool.token1)) return;
  let p0: unknown;
  let p1: unknown;
  try {
    [p0, p1] = await Promise.all([
      read.readContract({ address: AAVE_V3.oracle as Address, abi: AAVE_ORACLE_ABI, functionName: "getAssetPrice", args: [t0.address] }),
      read.readContract({ address: AAVE_V3.oracle as Address, abi: AAVE_ORACLE_ABI, functionName: "getAssetPrice", args: [t1.address] }),
    ]);
  } catch {
    return;
  }
  if (typeof p0 !== "bigint" || typeof p1 !== "bigint" || p0 <= 0n || p1 <= 0n) return;
  const poolPrice = poolPriceToken0InToken1(sqrtP, t0.decimals, t1.decimals); // token1 per token0
  const oraclePrice = Number(p0) / Number(p1);
  const delta = Math.abs(poolPrice - oraclePrice) / oraclePrice;
  if (!(delta <= MAX_QUOTE_DIVERGENCE)) {
    throw new Error(
      `The pool's price for ${pool.token0}/${pool.token1} (${poolPrice.toPrecision(6)}) is ${(delta * 100).toFixed(1)}% from the price the Chainlink feeds Aave uses give (${oraclePrice.toPrecision(6)}), so the price band would not protect you. Nothing was signed — wait a few minutes and try again; your position and your loan are unchanged.`,
    );
  }
}

/**
 * RT-20261126-23: the borrow was sized from the page's price read, and the open carries the minimum health factor the
 * owner saw (`openMinHfWad`), which the router enforces. This re-reads the price the borrow was sized from (Aave's
 * oracle and liquidation threshold, as Review did) just before any prompt, so a fall since Review is said here — not as
 * an open that reverts `EntryHfTooLow` after an approval and a signature. It is a courtesy, not the protection: a lying
 * read RPC could pass it, and the router's check still refuses. cbZEC's own fresh check runs in `cbZecSignTimeRefusal`.
 * Returns the refusal sentence, or null to go ahead.
 */
export async function signTimeHfRefusal(ctx: RunContext, input: OpenPlanInput): Promise<string | null> {
  const minWad = openMinHfWad(input);
  if (input.collateral === "cbZEC" || minWad === 0n) return null;
  const token = BASE_TOKENS[input.collateral];
  const [price, cfg] = await safeMulticall(ctx.read, [
    { address: AAVE_V3.oracle, abi: AAVE_ORACLE_ABI, functionName: "getAssetPrice", args: [token.address] },
    { address: AAVE_V3.poolDataProvider, abi: POOL_DATA_PROVIDER_ABI, functionName: "getReserveConfigurationData", args: [token.address] },
  ]);
  const lt = Array.isArray(cfg) && typeof cfg[2] === "bigint" ? cfg[2] : null;
  if (typeof price !== "bigint" || price <= 0n || lt === null || lt <= 0n) {
    return `${input.collateral}'s price could not be re-read just now, so this loan cannot be checked against the health factor you reviewed. Nothing was signed. Try again in a minute.`;
  }
  // Collateral value and debt in Aave's 8-decimal USD, as the venue counts them (USDC at $1).
  const collateralUsd8 = (toAtomic(input.collateralAmount, token.decimals) * price) / 10n ** BigInt(token.decimals);
  const debtUsd8 = openBorrowAtomic(input) * 100n;
  const landedWad = (collateralUsd8 * lt * 10n ** 18n) / (10_000n * debtUsd8);
  if (landedWad >= minWad) return null;
  const hf = (w: bigint) => (Number(w / 10n ** 14n) / 1e4).toFixed(2);
  return `${input.collateral}'s price has moved since you reviewed this loan: at today's price it would open at a health factor of ${hf(landedWad)}, under the ${(input.minEntryHf ?? input.entryHf ?? 0).toFixed(2)} you reviewed. Nothing was signed. Go back to Review to see the new numbers.`;
}

/**
 * Open flow: approve (if needed) → permit signature → [band quote] → the one
 * transaction (createAccountAndExec / execWithCallback) → optional grant.
 */
export async function runOpen(
  ctx: RunContext,
  input: OpenPlanInput,
  calls: PlannedCall[],
  emit: Emit,
  /** The sized budget lines, or the Error that stopped them being sized (the grant step is then blocked with that reason). */
  grantLimits?: { token: Address; amountPerPeriod: bigint }[] | Error,
  /** Next up 13: `grantLineCaps` for the same debt — a carried live line is checked against it (absent = none carried). */
  grantCaps?: Readonly<Record<string, bigint>>,
  /** Next up 130: a fresh account read (the page's own query, refetched), compared with `input.grantSizedFrom` before a re-grant. */
  rereadAccount?: () => Promise<AccountRead | null>,
): Promise<OpenResult> {
  const d = input.deployment;
  if (!d || d.demo) {
    emit({ type: "blocked", step: 1, reason: "No live deployment configured." });
    return null;
  }
  // Next up 152: an open this browser sent and never saw finish (a reload after "Do not sign again", a tab closed during
  // the keeper's steps, or a throw after the open landed) is resolved before anything is signed again.
  const sentOpen = sentOpenOf(ctx.owner);
  if (sentOpen) {
    emit({
      type: "blocked",
      step: calls.find((c) => c.kind === "open")?.step ?? sentOpen.step,
      reason: sentOpen.landed
        ? `Your last open from this browser landed (transaction ${sentOpen.hash}) but the steps after it did not finish. Nothing was signed. Check Positions, and grant the keeper permission from the dashboard if it is missing; then say so on this page to start another.`
        : `Your last open from this browser was sent (transaction ${sentOpen.hash}) and its result was never read. Nothing was signed, so it is not opened twice. Check it again on this page, or check Positions.`,
    });
    return null;
  }
  /** Next up 152: this flow's open hash once broadcast — the only guard record this flow may clear. */
  const openSent: { hash: Hex | null } = { hash: null };
  if (!input.predictedAccount) {
    // Next up 45: a live deployment whose account read failed — say that, not "no deployment".
    emit({ type: "blocked", step: 1, reason: "Your Oilskin account could not be read just now, so nothing can be signed until it is. Nothing was signed. Try again in a minute." });
    return null;
  }
  // Before ANY prompt: the approve's guardedWrite used to be the first thing to run and refused a wrong chain.
  // Now that the approve can be skipped, the Permit2 signature could otherwise be the first prompt, unchecked.
  if (ctx.wallet.chainId !== CHAIN_ID) {
    emit({ type: "blocked", step: calls.find((c) => c.required)?.step ?? 1, reason: `Your wallet is on chain ${ctx.wallet.chainId ?? "?"}; switch it to Base (${CHAIN_ID}) first.` });
    return null;
  }
  const asset = { address: BASE_TOKENS[input.collateral].address, decimals: BASE_TOKENS[input.collateral].decimals };
  let permit: PermitSig | null = null;

  // The venue's entry guard (MASTER-PLAN D18), asked before any prompt: a guarded venue refuses a deposit or a
  // borrow while its price check refuses, and the user should read why before approving anything, not as a
  // failed transaction after an approval and a signature. Fails closed when the check cannot be made.
  // cbZEC's lane (and, for every collateral, a suspect lane) is re-read here; its entry check is asked of the pinned
  // venue there, so the registry-routed check below is for cbBTC / WETH.
  // D26: the owner's switch over new liquidity positions, re-read now — the page's read may be minutes old, and the
  // router would refuse the open anyway (`LpEntriesClosed`) after an approval and a signature.
  if (input.strategy === "lp") {
    const lp = await readLpEntries(ctx.read, d.registry);
    if (lp.closed) {
      emit({ type: "blocked", step: calls.find((c) => c.required)?.step ?? 1, reason: `${lpEntriesClosedLine(lp.reason)} Nothing was signed.` });
      return null;
    }
  }
  const laneRefusal = await cbZecSignTimeRefusal(ctx, input, d);
  if (laneRefusal) {
    emit({ type: "blocked", step: calls.find((c) => c.required)?.step ?? 1, reason: laneRefusal });
    return null;
  }
  if (input.collateral !== "cbZEC") {
    const entry = await readEntryCheck(ctx.read, d.registry, asset.address, input.collateral);
    const refusal = entryRefusal(entry);
    if (refusal) {
      emit({ type: "blocked", step: calls.find((c) => c.required)?.step ?? 1, reason: refusal });
      return null;
    }
  }
  // RT-20261124-28: the pending-change warning RISKS §16 names was shown only on the dashboard, so an open could put
  // new collateral (and a keeper grant) behind a lending contract about to be replaced, unwarned. Re-read at sign
  // time; a registry that does not answer refuses (fail closed).
  // RT-20261203-12: the same sign-time block runs for cbZEC. Its lane read shuts on a pending `pendingVenue` but never
  // read `pendingPreviousVenueRemoval`, so an announced removal of a previous cbZEC venue was skipped — and once
  // applied the keeper is refused `KeeperAssetNotAllowed` until the owner re-allows.
  let listChange: string | null;
  try {
    listChange = await readPendingListChange(ctx.read, d.registry, asset.address);
  } catch {
    emit({ type: "blocked", step: calls.find((c) => c.required)?.step ?? 1, reason: `Whether a change of ${input.collateral}'s lending contract is announced could not be read just now. Nothing was signed. Try again in a minute.` });
    return null;
  }
  if (listChange) {
    emit({ type: "blocked", step: calls.find((c) => c.required)?.step ?? 1, reason: `New ${input.collateral} positions wait while ${listChange}: opening now would put new collateral behind a lending contract list that is about to change, and the keeper stops acting on ${input.collateral} once it does until you allow it again. Nothing was signed. Your dashboard shows the change; open after it takes effect.` });
    return null;
  }
  const hfRefusal = await signTimeHfRefusal(ctx, input);
  if (hfRefusal) {
    emit({ type: "blocked", step: calls.find((c) => c.required)?.step ?? 1, reason: hfRefusal });
    return null;
  }

  // The keeper grant is decided BEFORE any prompt (reduction 2 and its review): a grant that cannot be sized is
  // refused now, not after the position is open; a live grant that covers this open is not asked again; and a
  // re-grant carries every live line forward (account.grant deletes the lines it is not given).
  const grantStep = calls.find((c) => c.kind === "grant");
  let grantDecision: { skip: true } | { lines: { token: Address; amountPerPeriod: bigint }[] } | null = null;
  /** Next up 130: the account as re-read before the first prompt; the grant is checked against it once the open landed. */
  let checkedBasis: SizingBasis | null = null;
  // A pool token this app cannot know is permanent, not a failed read: the open goes ahead and its grant is
  // refused by name after it (the plan said so before the button). Every other sizing failure stops here.
  if (grantStep && d.keeper && grantLimits !== undefined && !(grantLimits instanceof GrantTokenUnknown)) {
    const firstStep = calls.find((c) => c.required)?.step ?? grantStep.step;
    if (grantLimits instanceof Error) {
      emit({ type: "blocked", step: firstStep, reason: `The keeper permission cannot be sized, so nothing was signed and nothing is open: ${grantLimits.message}. If a read failed, try again in a minute; in Advanced mode you can also open without keeper protection.` });
      return null;
    }
    // Next up 130: `account.grant` replaces every line, and this sizing came from the page's read (up to 30 s old).
    // A position, a borrow or the account itself appearing since (another tab) would lose or shrink its line — or
    // skip the live-grant read altogether — so the account is re-read now, before any prompt, and again just before
    // the grant is sent (after the open has landed, below).
    if (input.accountDeployed || rereadAccount) {
      const now_ = await freshBasis(rereadAccount);
      if (!input.grantSizedFrom || !now_) {
        emit({ type: "blocked", step: firstStep, reason: "Your account could not be re-read just now, so a new keeper permission could drop a budget another position needs. Nothing was signed and nothing is open. Try again in a minute." });
        return null;
      }
      const changed = sizingChanged(input.grantSizedFrom, now_);
      if (changed) {
        emit({ type: "blocked", step: firstStep, reason: `Your account changed: ${changed}. The keeper permission would have been sized without it, so nothing was signed and nothing is open. The page has re-read your account; review and try again.` });
        return null;
      }
      checkedBasis = now_;
    }
    // Next up 45 (RT-20261124-16): "new" is the page's read; the predicted account's code is read again here, before any
    // prompt. A read that fails, or code already there (another tab created it, or a read that failed quietly), would
    // size the grant from zero and skip the live grant — deleting every budget line the account already holds.
    if (!input.accountDeployed) {
      let code: string | undefined;
      try {
        code = await ctx.read.getCode({ address: input.predictedAccount });
      } catch {
        emit({ type: "blocked", step: firstStep, reason: "Your Oilskin account could not be checked just now, so a new keeper permission could drop a budget another position needs. Nothing was signed and nothing is open. Try again in a minute." });
        return null;
      }
      if (code && code !== "0x") {
        emit({ type: "blocked", step: firstStep, reason: "Your Oilskin account already exists, but this page read it as new, so the keeper permission was sized without your loan and positions. Nothing was signed and nothing is open. Refresh the page and try again." });
        return null;
      }
    }
    // An account not yet deployed can hold no grant. A deployed one's grant must be read IN FULL: a re-grant
    // built on a partial read would delete the lines it could not see.
    let live: KeeperGrantRead | null = null;
    if (input.accountDeployed) {
      try {
        live = await readKeeperGrant(ctx.read, input.predictedAccount, d.keeper, d.router);
      } catch {
        live = null;
      }
      if (!live || live.complete === false) {
        emit({ type: "blocked", step: firstStep, reason: "Your account's current keeper permission could not be read in full, so a new one could delete budgets it holds for your other positions. Nothing was signed and nothing is open. Try again in a minute." });
        return null;
      }
    }
    const now = ctx.nowSeconds();
    if (grantCoversOpen(live, { router: d.router, selector: UNWIND_SELECTOR, keeper: d.keeper }, grantLimits, now)) {
      grantDecision = { skip: true };
    } else {
      const merged = mergeGrantLines(grantLimits, live && live.active && live.expiry > now ? live.tokens : [], input.grantSizingComplete !== true, grantCaps);
      if (merged instanceof Error) {
        emit({ type: "blocked", step: firstStep, reason: `The keeper permission cannot be built, so nothing was signed: ${merged.message}.` });
        return null;
      }
      grantDecision = { lines: merged };
    }
  }

  for (const c of calls) {
    if (c.kind === "approve") {
      // Reduction 1 (FLOWS.md §9): the approve is decided by the allowance read NOW, not by the plan's
      // read — a stale "enough" must not leave the open to fail on the Permit2 pull, and a stale "short"
      // must not cost a needless prompt. An unreadable allowance asks (the same safe direction as the plan).
      const allowance = await readPermit2Allowance(ctx.read, asset.address, ctx.owner);
      const needed = allowance === undefined || allowance < toAtomic(input.collateralAmount, asset.decimals);
      if (!needed) {
        emit({ type: "skipped", step: c.step });
        continue;
      }
      const spec: WriteSpec = { address: asset.address, abi: ERC20_ABI, functionName: "approve", args: [PERMIT2, 2n ** 256n - 1n], data: c.data as Hex };
      const hash = await guardedWrite(ctx, c.step, spec, emit);
      if (!hash) return null;
      continue;
    }
    // A grant the plan called not needed still goes out when the sign-time read says it no longer covers.
    if (!c.required && !(c.kind === "grant" && grantDecision)) continue;
    if (c.kind === "permit-signature") {
      const amount = toAtomic(input.collateralAmount, asset.decimals);
      const nonce = randomNonce();
      const deadline = BigInt(input.deadline);
      emit({ type: "signing", step: c.step });
      try {
        const signature = await ctx.wallet.signTypedData(permitTypedData(asset.address, amount, input.predictedAccount, nonce, deadline));
        permit = { nonce, deadline, signature };
        emit({ type: "done", step: c.step });
      } catch (e) {
        emit({ type: "failed", step: c.step, error: shortenRevert((e as Error).message ?? String(e)) });
        return null;
      }
    } else if (c.kind === "open") {
      if (!permit) {
        emit({ type: "blocked", step: c.step, reason: "The permit signature is missing." });
        return null;
      }
      // "hold" runs through StrategyRouter.openBorrowOnly, which takes no band:
      // nothing is deposited into a pool, so there is no pool price to bound.
      let band: PriceBand = { minSqrtPriceX96: 1n, maxSqrtPriceX96: 1n };
      if (input.strategy === "lp") {
        try {
          band = await quoteBand(ctx.read, lpVenueFor(d, input.poolVenue), input.enginePoolId as `0x${string}`, input.bandToleranceBps);
        } catch (e) {
          emit({ type: "blocked", step: c.step, reason: shortenRevert((e as Error).message) });
          return null;
        }
      }
      const spec = encodeOpenWrite(input, permit, band);
      // Next up 46 (RT-20261126-7): once the open is sent, a receipt read that fails (a 429, a timeout) must never send
      // the owner back to the start — "Try again" signed a second permit and a second open of the same size.
      const sent = openSent;
      const tap: Emit = (e) => {
        if (e.type === "submitted" && e.step === c.step) {
          sent.hash = e.hash;
          markOpenSent(ctx.owner, c.step, e.hash); // Next up 152: written before anything else can fail
        }
        emit(e);
      };
      let hash: Hex | null;
      try {
        hash = await guardedWrite(ctx, c.step, spec, tap);
      } catch (e) {
        if (!sent.hash) throw e; // nothing was broadcast (the wallet refused, say): starting again is safe, as before
        // A keeper permission this open would still have asked for (review of Next up 46: not when protection is off, no
        // keeper is deployed, or the live grant already covers the open).
        const grantLeft = !!d.keeper && calls.some((x) => x.kind === "grant") && !(grantDecision && "skip" in grantDecision);
        emit({
          type: "unconfirmed",
          step: c.step,
          hash: sent.hash,
          grantLeft,
          reason: `Your open was sent (transaction ${sent.hash}) but this page could not read its result: ${shortenRevert((e as Error).message ?? String(e))}. Do not sign again. Check Positions; the transaction goes on on-chain whether or not this page can read it.${grantLeft ? " The keeper permission was not asked: grant it from the dashboard once Positions shows this position." : ""}`,
        });
        return { account: input.predictedAccount, unconfirmed: { step: c.step, hash: sent.hash } };
      }
      if (!hash) {
        if (sent.hash) clearOpenSent(ctx.owner, sent.hash); // mined and reverted, or cancelled / replaced: nothing opened
        return null;
      }
      markOpenLanded(ctx.owner, hash); // Next up 152: until the flow ends, a reload or a re-run is refused (no second open)
    } else if (c.kind === "keeper-asset") {
      // Review of Next up 44: the list holds a previous contract, so the open did not consent for the keeper; the
      // owner's explicit allow, the list shown. The position is OPEN here: nothing may return null or throw (a "Try
      // again" would open a second position) — a refusal is said, and the dashboard can allow it later.
      const allowSent: { hash: Hex | null } = { hash: null };
      const allowTap: Emit = (e) => {
        if (e.type === "submitted" && e.step === c.step) allowSent.hash = e.hash;
        emit(e);
      };
      try {
        const hash = await runKeeperAsset(ctx, { account: input.predictedAccount, router: d.router, registry: d.registry, asset: COLLATERAL_ASSETS[input.collateral].address as Address, shown: input.keeperAssetVenues ?? [] }, allowTap, c.step);
        if (!hash) emit({ type: "failed", step: c.step, error: "The keeper was not allowed on this collateral. Your position is open; allow it from the dashboard, after reading its lending contracts." });
      } catch (e) {
        emit({
          type: "failed",
          step: c.step,
          error: allowSent.hash
            ? `The keeper's allow was sent (transaction ${allowSent.hash}) but its result could not be read. Your position is open; the dashboard shows whether the keeper is paused on this collateral.`
            : `The keeper was not allowed on this collateral (${shortenRevert((e as Error).message ?? String(e))}). Your position is open; allow it from the dashboard, after reading its lending contracts.`,
        });
      }
    } else if (c.kind === "grant") {
      if (!d.keeper) continue;
      if (grantDecision && "skip" in grantDecision) {
        emit({ type: "skipped", step: c.step });
        continue;
      }
      // From here the position is OPEN: a grant that fails must not return null, or SignStep's
      // "Try again from where it stopped" re-runs the whole flow and opens a second position.
      const opened = { account: input.predictedAccount };
      if (grantLimits instanceof Error || !grantDecision) {
        // Next up 153: no sizing at all (a caller that passed no limits) is refused by name, never signed with no
        // lines — `account.grant` replaces every line, so an empty grant deletes every budget the keeper holds.
        emit({ type: "blocked", step: c.step, reason: `The keeper permission was not built: ${grantLimits instanceof Error ? grantLimits.message : "it has no budgets to set"}. Your position is open; you can grant it later from the dashboard.` });
        return openFlowEnded(ctx.owner, openSent.hash, opened);
      }
      // Next up 130 (review): the wallet prompts and the open took time — another tab may have opened a position or
      // borrowed meanwhile. Only this open's own position and borrow may have appeared since the check above.
      if (checkedBasis) {
        const now_ = await freshBasis(rereadAccount);
        // This open created the account if it did not exist: compare as deployed.
        const changed = now_ ? sizingChanged({ ...checkedBasis, deployed: true }, now_, { newIds: input.strategy === "lp" ? 1 : 0, extraDebtUsdc: input.borrowUsdc }) : "your account could not be re-read";
        if (changed) {
          emit({ type: "blocked", step: c.step, reason: `The keeper permission was not sent: ${changed}, so it would have been sized without that. Your position is open; grant the keeper permission from the dashboard, which sizes it from everything the account holds.` });
          return openFlowEnded(ctx.owner, openSent.hash, opened);
        }
      }
      let spec: WriteSpec;
      try {
        spec = encodeGrantWrite({ account: input.predictedAccount, deployment: d, tokenLimits: grantDecision.lines, nowSeconds: ctx.nowSeconds() });
      } catch (e) {
        emit({ type: "blocked", step: c.step, reason: `The keeper permission could not be built: ${(e as Error).message} Your position is open; you can grant it later from the dashboard.` });
        return openFlowEnded(ctx.owner, openSent.hash, opened);
      }
      try {
        await guardedWrite(ctx, c.step, spec, emit);
      } catch (e) {
        emit({ type: "failed", step: c.step, error: `${shortenRevert((e as Error).message ?? String(e))} Your position is open; you can grant the keeper permission later from the dashboard.` });
      }
      return openFlowEnded(ctx.owner, openSent.hash, opened);
    }
  }
  return openFlowEnded(ctx.owner, openSent.hash, { account: input.predictedAccount });
}

/** Next up 152: the open flow ended with the position open and every later step done or refused by name — no guard left. */
function openFlowEnded<T>(owner: Address, hash: Hex | null, r: T): T {
  if (hash) clearOpenSent(owner, hash);
  return r;
}

/** Next up 130: the account re-read through the page's own query, as a sizing basis; null when it cannot be read. */
async function freshBasis(reread: (() => Promise<AccountRead | null>) | undefined): Promise<SizingBasis | null> {
  if (!reread) return null;
  try {
    return sizingBasisOf(await reread());
  } catch {
    return null;
  }
}

/** The wallet's ERC-20 allowance to Permit2 for `token`; undefined when it cannot be read (never guessed). */
export async function readPermit2Allowance(read: ReadClient, token: Address, owner: Address): Promise<bigint | undefined> {
  try {
    const v = await read.readContract({ address: token, abi: ERC20_ABI, functionName: "allowance", args: [owner, PERMIT2] });
    return typeof v === "bigint" ? v : undefined;
  } catch {
    return undefined;
  }
}

/** True only for the chain refusing the call (a revert), never for a transport failure (timeout, HTTP, rate limit). */
export function isExecutionRevert(e: unknown): boolean {
  for (let cur = e as { name?: string; code?: number; message?: string; details?: string; cause?: unknown } | undefined, i = 0; cur && i < 8; cur = cur.cause as typeof cur, i++) {
    if (cur.name === "ExecutionRevertedError" || cur.name === "ContractFunctionRevertedError") return true;
    if (cur.code === 3) return true; // JSON-RPC "execution reverted" with revert data
    if (/execution reverted|reverted with/i.test(`${cur.message ?? ""} ${cur.details ?? ""}`)) return true;
  }
  return false;
}

export type UnwindWithdrawDecision = { withdraw: true } | { withdraw: false; reason: string };

/**
 * FS-2 (2026-11-23): does this Close take the collateral back? Asked of the chain, not of the page.
 *
 * The dashboard closes one position at a time. `withdrawAmount = max` on every Close made an account with two
 * positions unclosable: the first Close reverted `ExitHfTooLow` when its proceeds did not clear the loan, and
 * once they did, the next found nothing to withdraw (`NothingToWithdraw` on Morpho). Deciding from what the page
 * had read was tried and rejected: the page's list can be 30 s stale (the keeper may have closed a position) and
 * a collateral row can fail silently — both would have sent 0 on a Close where max worked, stranding collateral.
 *
 * So: simulate max. If it passes → max. Only if the chain REVERTS max (not a transport error) AND accepts the
 * same Close with 0 → 0, with the revert as the stated reason. If 0 fails too, keep max and let guardedWrite
 * report the real refusal. A disputed venue price (RISKS §8 residual (b)) means no collateral leaves: 0.
 */
export async function decideUnwindWithdraw(ctx: RunContext, input: UnwindPlanInput, band: PriceBand): Promise<UnwindWithdrawDecision> {
  const estimate = (spec: WriteSpec) => ctx.gas.estimateGas({ account: ctx.owner, to: spec.address, data: spec.data });
  const keep = encodeUnwindWrite({ ...input, withdrawCollateral: false }, band);
  if (input.withdrawRefusedReason) {
    return { withdraw: false, reason: `collateral does not leave a lending venue whose price is disputed: ${input.withdrawRefusedReason}` };
  }
  try {
    await estimate(encodeUnwindWrite({ ...input, withdrawCollateral: true }, band));
    return { withdraw: true };
  } catch (e) {
    if (!isExecutionRevert(e)) return { withdraw: true };
    try {
      await estimate(keep);
    } catch {
      return { withdraw: true };
    }
    return { withdraw: false, reason: shortenRevert((e as Error).message ?? String(e)) };
  }
}

/**
 * Unwind: fetch a REAL swap quote from the pool (cross-checked against the
 * Aave oracle) and read the floor the adapter will enforce, quote the price
 * band, decide the withdrawal from the chain (FS-2), then one execWithCallback. No quote → no transaction.
 *
 * `input.withdrawCollateral` is what the plan SHOWED the user. If the chain's answer differs at sign time,
 * nothing is signed: `onDecision` hands the new answer back so the page can show it, and the user presses again.
 */
export async function runUnwind(
  ctx: RunContext,
  input: Omit<UnwindPlanInput, "quote">,
  position: { enginePoolId: `0x${string}`; poolAddress: Address; venue?: "engine" | "direct" },
  emit: Emit,
  onDecision?: (d: UnwindWithdrawDecision) => void,
): Promise<Hex | null> {
  const d = input.deployment;
  if (!d || d.demo || !input.account) {
    emit({ type: "blocked", step: 1, reason: "No live deployment configured." });
    return null;
  }
  let quote: QuotedSwap;
  try {
    quote = await quoteUnwindSwap({ read: ctx.read, deployment: d, poolAddress: position.poolAddress, maxSlippageBps: input.bandToleranceBps });
  } catch (e) {
    emit({ type: "blocked", step: 1, reason: e instanceof QuoteRefused ? e.plain : `The swap could not be quoted, so nothing was signed: ${shortenRevert((e as Error).message)}` });
    return null;
  }
  emit({ type: "quoted", step: 1, quote });

  let band: PriceBand;
  try {
    band = await quoteBand(ctx.read, lpVenueFor(d, position.venue), position.enginePoolId, input.bandToleranceBps);
  } catch (e) {
    emit({ type: "blocked", step: 1, reason: shortenRevert((e as Error).message) });
    return null;
  }
  const decision = await decideUnwindWithdraw(ctx, { ...input, quote }, band);
  if (input.withdrawCollateral !== undefined && decision.withdraw !== input.withdrawCollateral) {
    onDecision?.(decision);
    emit({
      type: "blocked",
      step: 1,
      reason: decision.withdraw
        ? "The chain now accepts this Close with your collateral returned, which is not what the plan you read said. Nothing was signed; the plan has been updated — read it and press again."
        : `The chain now refuses to return your collateral in this Close (${decision.reason}), which is not what the plan you read said. Nothing was signed; the plan has been updated — read it and press again.`,
    });
    return null;
  }
  const spec = encodeUnwindWrite({ ...input, quote, withdrawCollateral: decision.withdraw, withdrawKeptReason: decision.withdraw ? null : decision.reason }, band);
  return guardedWrite(ctx, 1, spec, emit);
}

/**
 * Next up 1b: close a borrow-only position (no LP). Up to three prompts, in order: the USDC top-up (only when the
 * account holds less than the debt plus the margin), the close (`unwind` with no ids), and the sweep to the wallet.
 *
 * The debt and the account's USDC are read AGAIN at the click (`fresh`): if the top-up the chain now needs is
 * larger than the one the plan showed, nothing is signed and the page re-reads; a smaller need sends what was shown
 * (the rest comes back in the sweep), and no need skips the step. Whether the collateral comes back is asked of the
 * chain after the top-up has landed, as for an LP close (FS-2): max, unless the chain refuses max and accepts 0.
 * A close that leaves nothing owed is never held back by a price the page could not read (founder, 2026-11-28; D18).
 * The sweep is its own transaction: if it fails (cbZEC's issuer can block a transfer), the repay stands.
 */
export async function runHoldClose(
  ctx: RunContext,
  input: HoldCloseInput,
  fresh: () => Promise<{ debtUnits: bigint; accountUsdc: bigint; venueCollateral?: bigint }>,
  emit: Emit,
  onDecision?: (d: { refresh: true } | UnwindWithdrawDecision) => void,
): Promise<Hex | null> {
  const d = input.deployment;
  if (!d || d.demo || !input.account) {
    emit({ type: "blocked", step: 1, reason: "No live deployment configured." });
    return null;
  }
  let now: { debtUnits: bigint; accountUsdc: bigint; venueCollateral?: bigint };
  try {
    now = await fresh();
  } catch (e) {
    emit({ type: "blocked", step: 1, reason: `Your loan could not be read just now, so nothing was signed: ${shortenRevert((e as Error).message ?? String(e))}` });
    return null;
  }
  const shownTopUp = holdCloseTopUp(input.debtUnits, input.accountUsdc);
  const needed = holdCloseTopUp(now.debtUnits, now.accountUsdc);
  if (needed > shownTopUp) {
    onDecision?.({ refresh: true });
    emit({ type: "blocked", step: 1, reason: "Your loan has grown since this page read it, so the USDC to send is now more than the plan you read. Nothing was signed; the plan has been updated — read it and press again." });
    return null;
  }
  const writes = encodeHoldCloseWrites({ ...input, withdrawCollateral: true });
  const sweep = writes.find((w) => w.kind === "sweep")!;
  const runSweep = async (): Promise<boolean> => {
    // The repay stands whatever the sweep does; a refusal here is reported on this step alone.
    try {
      return (await guardedWrite(ctx, sweep.step, sweep.spec, emit)) !== null;
    } catch (e) {
      emit({ type: "failed", step: sweep.step, error: `Moving the coins to your wallet did not complete: ${shortenRevert((e as Error).message ?? String(e))}. Your loan stays repaid; press again to retry this step.` });
      return false;
    }
  };
  // Nothing owed and nothing left on a venue: an earlier close already landed, only the coins are still in the account.
  if (now.debtUnits === 0n && now.venueCollateral === 0n) {
    for (const w of writes) if (w.kind !== "sweep") emit({ type: "skipped", step: w.step });
    await runSweep();
    return null;
  }
  if (shownTopUp > 0n) {
    const step = writes[0]!.step;
    if (needed === 0n) emit({ type: "skipped", step });
    else {
      // Send what is needed NOW (never more than the plan showed): a retry after a top-up landed sends no double.
      const top = encodeHoldCloseWrites({ ...input, debtUnits: now.debtUnits, accountUsdc: now.accountUsdc, withdrawCollateral: true })[0]!;
      if (!(await guardedWrite(ctx, step, top.spec, emit))) return null;
    }
  }
  // Ask the chain, now that the USDC is in place, whether the collateral can come back.
  const closeAt = writes.find((w) => w.kind === "unwind")!;
  const keep = encodeHoldCloseWrites({ ...input, withdrawCollateral: false }).find((w) => w.kind === "unwind")!.spec;
  let decision: UnwindWithdrawDecision = { withdraw: true };
  try {
    await ctx.gas.estimateGas({ account: ctx.owner, to: closeAt.spec.address, data: closeAt.spec.data });
  } catch (e) {
    if (isExecutionRevert(e)) {
      try {
        await ctx.gas.estimateGas({ account: ctx.owner, to: keep.address, data: keep.data });
        decision = { withdraw: false, reason: shortenRevert((e as Error).message ?? String(e)) };
      } catch {
        /* both refused: keep max and let guardedWrite report the real refusal */
      }
    }
  }
  if (decision.withdraw !== input.withdrawCollateral) {
    onDecision?.(decision);
    emit({
      type: "blocked",
      step: closeAt.step,
      reason: decision.withdraw
        ? "The chain now accepts this close with your collateral returned, which is not what the plan you read said. Nothing more was signed; read the updated plan and press again."
        : `The chain now refuses to return your collateral in this close (${decision.reason}), which is not what the plan you read said. Nothing more was signed; read the updated plan and press again.`,
    });
    return null;
  }
  const spec = decision.withdraw ? closeAt.spec : keep;
  const hash = await guardedWrite(ctx, closeAt.step, spec, emit);
  if (!hash) return null;
  await runSweep();
  return hash;
}

/** Claim: the engine may compound (and therefore swap), so the claim carries a band and a deadline. */
export async function runClaim(ctx: RunContext, input: ClaimPlanInput, enginePoolId: `0x${string}` | null, emit: Emit): Promise<Hex | null> {
  const d = input.deployment;
  if (!d || d.demo || !input.account) {
    emit({ type: "blocked", step: 1, reason: "No live deployment configured." });
    return null;
  }
  if (!enginePoolId) {
    emit({ type: "blocked", step: 1, reason: "This position's pool could not be identified, so the price limit that protects the reward harvest cannot be set. Nothing was signed." });
    return null;
  }
  let band: PriceBand;
  try {
    band = await quoteBand(ctx.read, lpVenueFor(d, input.venue), enginePoolId, input.bandToleranceBps);
  } catch (e) {
    emit({ type: "blocked", step: 1, reason: shortenRevert((e as Error).message) });
    return null;
  }
  return guardedWrite(ctx, 1, encodeClaimWrite(input, band), emit);
}

/** The kill switch: account.revokeAll() — every grant on the account, gone. */
/**
 * Next up 44: allow the keeper on `asset` again. The registry's list is read again before the prompt; if it is not the
 * list the owner was shown, nothing is signed (the router would bind the keeper to a list the owner never read).
 */
export async function runKeeperAsset(
  ctx: RunContext,
  i: { account: Address; router: Address; registry: Address; asset: Address; shown: readonly Address[] },
  emit: Emit,
  step = 1,
): Promise<Hex | null> {
  let now: Address[];
  let pending: string | null;
  try {
    now = await readExitVenues(ctx.read, i.registry, i.asset);
    pending = await readPendingListChange(ctx.read, i.registry, i.asset);
  } catch (e) {
    emit({ type: "blocked", step, reason: `The lending contracts could not be read again, so nothing was signed: ${(e as Error).message}. Try again in a minute.` });
    return null;
  }
  if (pending) {
    // Review of Next up 44, kept by Next up 149 as belt and braces: the router now refuses an allow whose list changed
    // before it lands, so the owner would only lose the fee — read the new list once the change takes effect.
    emit({ type: "blocked", step, reason: `Nothing was signed: ${pending}. If it takes effect before your transaction lands, the router refuses the allow and only the network fee is spent. Allow it after the change takes effect, when you can read the new list.` });
    return null;
  }
  const same = now.length === i.shown.length && now.every((v, n) => v.toLowerCase() === i.shown[n]!.toLowerCase());
  if (!same) {
    emit({ type: "blocked", step, reason: "The registry's lending contracts for this collateral changed since you read them, so nothing was signed. Read the new list and try again." });
    return null;
  }
  // Next up 149: the hash of the list SHOWN (equal to the re-read here) — the router refuses it if the list changes
  // before this lands, so a change accepted inside the signing window, or a lying read, is never bound.
  return guardedWrite(ctx, step, encodeKeeperAssetWrite(i.account, i.router, i.asset, i.shown), emit);
}

export async function runRevokeAll(ctx: RunContext, account: Address, emit: Emit): Promise<Hex | null> {
  return guardedWrite(ctx, 1, encodeRevokeAllWrite(account), emit);
}

/** Grant (or renew) the keeper protection on its own, from the dashboard. */
export async function runGrant(
  ctx: RunContext,
  i: { account: Address; deployment: Deployment; tokenLimits: { token: Address; amountPerPeriod: bigint }[] },
  emit: Emit,
): Promise<Hex | null> {
  if (!i.deployment.keeper || i.deployment.demo) {
    emit({ type: "blocked", step: 1, reason: "No Oilskin keeper is configured for this site, so there is nothing to grant." });
    return null;
  }
  let spec: WriteSpec;
  try {
    spec = encodeGrantWrite({ account: i.account, deployment: i.deployment, tokenLimits: i.tokenLimits, nowSeconds: ctx.nowSeconds() });
  } catch (e) {
    emit({ type: "blocked", step: 1, reason: `The keeper permission could not be built: ${(e as Error).message}` });
    return null;
  }
  return guardedWrite(ctx, 1, spec, emit);
}

/** A token the grant must budget, with what is needed to size its line in ITS OWN units. */
export interface GrantTokenPricing {
  address: Address;
  symbol: string;
  decimals: number;
  /** USD per whole token. Non-finite or ≤ 0 = unknown → refused, never a wrong line. */
  priceUsd: number;
}

/**
 * Keeper budget lines for the protection grant — product policy caps, sized
 * from the WHOLE debt, not from the position at sign time: a compounding LP
 * grows, and the keeper sizes its repay against the debt it finds
 * (done-KEEPER §4). The 2× is that headroom plus accrued interest.
 *
 * Every token is sized in ITS OWN decimals at ITS OWN price (audit wave 2,
 * G-HIGH-1): the collateral's number used to be reused for the pool's other
 * token, so a cbBTC user in the WETH/USDC pool signed a WETH budget of
 * ≈ 7.5e-11 WETH and every keeper rung was refused on the swap approve while
 * the panel said "active". A token without a USD price is REFUSED (throws)
 * rather than given a 1-base-unit line that reads as "listed".
 *
 * Every line must be > 0 and unique: the chain refuses an
 * `amountPerPeriod == 0` line and refuses duplicates.
 *
 * These cap DIRECT transfers and approvals the keeper's call tree makes. Value
 * a protocol moves inside that tree (an Aave withdraw, an engine withdrawal)
 * is not bounded by them — the UI says so where it asks for the grant.
 */
/** 100k AERO per day covers any realistic fee transfer — the fixed AERO line. */
const AERO_GRANT_LINE = 10n ** 23n;
const atLeastOne = (x: bigint) => (x > 0n ? x : 1n);
/** The repay line: the whole debt plus accrued-interest headroom, in USDC base units. */
function usdcGrantLine(debtUsdc: number): bigint {
  return atLeastOne(BigInt(Math.ceil(Math.max(debtUsdc, 0) * 2 * 10 ** BASE_TOKENS.USDC.decimals)));
}
/** A priced token's line: 2 × the whole debt at its own price, in its own decimals. */
function pricedGrantLine(debtUsdc: number, priceUsd: number, decimals: number): bigint {
  return atLeastOne(BigInt(Math.ceil(((Math.max(debtUsdc, 0) * 2) / priceUsd) * 10 ** decimals)));
}

export function grantTokenLimits(debtUsdc: number, collateral: GrantTokenPricing, poolTokens: readonly GrantTokenPricing[]): { token: Address; amountPerPeriod: bigint }[] {
  const line = (t: GrantTokenPricing): bigint => {
    if (!Number.isFinite(t.priceUsd) || !(t.priceUsd > 0)) {
      throw new Error(`no USD price for ${t.symbol}, so its keeper budget cannot be sized`);
    }
    return pricedGrantLine(debtUsdc, t.priceUsd, t.decimals);
  };
  const usdc = usdcGrantLine(debtUsdc);
  const aero = AERO_GRANT_LINE;
  const lines = [
    { token: BASE_TOKENS.USDC.address as Address, amountPerPeriod: usdc },
    { token: collateral.address, amountPerPeriod: line(collateral) }, // swap of the non-USDC leg when it IS the collateral
    { token: BASE_TOKENS.AERO.address as Address, amountPerPeriod: aero },
  ];
  for (const t of poolTokens) {
    if (lines.some((l) => l.token.toLowerCase() === t.address.toLowerCase())) continue; // USDC, AERO, the collateral: already listed
    lines.push({ token: t.address, amountPerPeriod: line(t) }); // the pool's other leg, in ITS units
  }
  return lines;
}

/**
 * RT-20261128-18: the lowest cbZEC price a keeper line is sized or capped at — Chainlink ZEC/USD less item 14's 3 %
 * bound (`MAX_QUOTE_DIVERGENCE`, the same gap the cbZEC quote is flagged at). A cbZEC line is 2 × the debt at the
 * price, so a price the read RPC pushed toward zero would size a line with no ceiling; this floor keeps it under
 * about 2.06 × the debt at ZEC's price. A real slip of cbZEC below ZEC sizes at the floor: the line still repays the
 * whole debt until cbZEC trades under about half of ZEC (2 ÷ 0.97 ≈ 2.06 lines of debt at the floor price).
 * Design choice reusing an existing bound, not a chain fact. Null when ZEC/USD was not read.
 */
export function cbZecPriceFloorUsd(zecUsd: number | null | undefined): number | null {
  return typeof zecUsd === "number" && Number.isFinite(zecUsd) && zecUsd > 0 ? zecUsd * (1 - MAX_QUOTE_DIVERGENCE) : null;
}

/**
 * RT-20261128-18, review of d2ed604: the ZEC/USD a cbZEC keeper line's floor may be built from. Chainlink's answer is
 * read through the same RPC that answers the Morpho oracle and the pool's slot0, so on its own a lying RPC moves the
 * floor with the price it lies about. It is kept only when a second source outside that RPC — the yield service's
 * ZEC price, live, not flagged stale and fresh by `canSignWithView` — agrees within `MAX_PRICE_DISAGREEMENT_BPS`
 * (500 basis points, the Solana sign gate's bound; a design choice reused, not a chain fact). Null otherwise, and a
 * null floor sizes and caps no cbZEC line. Pure: the service view and the time are passed in.
 */
export function agreedZecUsd(i: { chainlinkUsd: number | null | undefined; service: Pick<SolanaBorrowView, "source" | "stale" | "sampledAt" | "zecPriceUsd"> | null; now: number }): number | null {
  const c = i.chainlinkUsd;
  if (typeof c !== "number" || !Number.isFinite(c) || !(c > 0)) return null;
  if (!i.service || !canSignWithView(i.service, "live", i.now)) return null;
  const s = i.service.zecPriceUsd;
  if (typeof s !== "number" || !Number.isFinite(s) || !(s > 0)) return null;
  return (Math.abs(c - s) / s) * 10_000 <= MAX_PRICE_DISAGREEMENT_BPS ? c : null;
}

/**
 * A cbZEC price raised to `cbZecPriceFloorUsd` and capped at the agreed ZEC/USD (RT-20261203-9). Undefined when there
 * is no floor (ZEC/USD unread) or no usable price: an unbounded cbZEC price never sizes or caps a keeper line (review
 * of d2ed604 — the pool-token line and the carried-line cap used to take the raw pool price when ZEC/USD was unread).
 *
 * RT-20261203-9: the floor alone left the pool-token line with no ceiling. A pool spot pushed above ZEC/USD shrank the
 * cbZEC line (2 × debt ÷ price), and a later keeper close charged at the real price could exceed it — `TokenBudgetExceeded`
 * for the grant's life. The collateral path already takes the lower of the Morpho oracle and the spot (founder answer
 * e), so this keeps the pool-token line and the cap in the same small documented band: [ZEC/USD − 3 %, ZEC/USD]. A push
 * above ZEC/USD can no longer shrink the line; a genuine spot below the floor still sizes at the floor.
 */
export function boundCbZecPrice(priceUsd: number | undefined, zecUsd: number | null | undefined): number | undefined {
  const floor = cbZecPriceFloorUsd(zecUsd);
  if (floor === null || typeof priceUsd !== "number" || !Number.isFinite(priceUsd) || priceUsd <= 0) return undefined;
  // `floor !== null` means `zecUsd` was a finite number > 0 (else `cbZecPriceFloorUsd` returned null).
  const ceiling = zecUsd as number;
  return Math.min(Math.max(priceUsd, floor), ceiling);
}

/**
 * The prices `grantLineCaps` is built from on the dashboard's re-grant and /new's open (one rule for both): every pool
 * price read, cbBTC and WETH at their Aave reserve price, and cbZEC at `cbZecGrantPriceUsd`'s answer when it was read.
 * RT-20261127-17: a carried live cbZEC line must keep a cap even when that answer is missing (the pinned lane not
 * readable, a position whose pool left `CURATED_POOLS`), or every renewal is refused and the keeper's line lapses at
 * expiry — so cbZEC falls back to the pool price read (floored), else to the ZEC/USD floor, a source independent of
 * the curated list. No cbZEC key only when none of them was read.
 */
export function grantCapPrices(i: { implied: Readonly<Partial<Record<string, number>>>; market: Pick<MarketRead, "reserves" | "zecUsdAgreed">; cbZecPrice?: number }): Partial<Record<string, number>> {
  const cbZEC = i.cbZecPrice ?? boundCbZecPrice(i.implied.cbZEC, i.market.zecUsdAgreed) ?? cbZecPriceFloorUsd(i.market.zecUsdAgreed) ?? undefined;
  // The raw pool price is never spread through: cbZEC is keyed only by its bounded price (review of d2ed604).
  const { cbZEC: _rawPoolPrice, ...rest } = i.implied;
  return {
    ...rest,
    cbBTC: i.market.reserves.cbBTC?.priceUsd ?? i.implied.cbBTC,
    WETH: i.market.reserves.WETH?.priceUsd ?? i.implied.WETH,
    ...(cbZEC !== undefined ? { cbZEC } : {}),
  };
}

/**
 * The most this app would ever set for each token's keeper line (Next up 13): `grantTokenLimits`'s own rule —
 * 2 × the whole debt at the token's price, in its decimals; USDC 2 × the debt; AERO the fixed line — for every
 * `BASE_TOKENS` token with a price in `pricesUsd` (USDC and AERO need none). A re-grant carries a live line only
 * up to this, so a line the read RPC inflated is refused rather than re-signed. Keys are lower-cased addresses; a
 * token with no price has no key, and a carried line for it is refused.
 */
export function grantLineCaps(debtUsdc: number, pricesUsd: Readonly<Partial<Record<string, number>>>): Record<string, bigint> {
  const out: Record<string, bigint> = {
    [BASE_TOKENS.USDC.address.toLowerCase()]: usdcGrantLine(debtUsdc),
    [BASE_TOKENS.AERO.address.toLowerCase()]: AERO_GRANT_LINE,
  };
  for (const [sym, t] of Object.entries(BASE_TOKENS)) {
    if (sym === "USDC" || sym === "AERO") continue;
    const p = pricesUsd[sym];
    if (typeof p === "number" && Number.isFinite(p) && p > 0) out[t.address.toLowerCase()] = pricedGrantLine(debtUsdc, p, t.decimals);
  }
  return out;
}

/**
 * Pricing for a pool's tokens from the market read: USDC is $1 by definition,
 * cbBTC / WETH come from their Aave reserve price, AERO carries no price (its
 * line is fixed and never sized), and any symbol this app does not know is
 * refused by name — the keeper budget for it cannot be sized, so no grant is
 * built rather than a wrong one.
 */
/**
 * A pool token this app does not know (not in BASE_TOKENS: LINK, USDT, cbETH): a permanent fact about the pool,
 * not a failed read. Its keeper line can never be sized, so retrying does not help. An open into such a pool
 * goes ahead and its grant is refused by name after it (the plan says so first); a HELD position in such a pool
 * is skipped when sizing, and a live line for it is NOT carried (`mergeGrantLines`, Next up 13): this app never
 * sets one, so only a grant signed elsewhere could hold it.
 */
export class GrantTokenUnknown extends Error {}

export function grantPoolTokenPricing(symbols: readonly string[], market: MarketRead, poolImplied: Readonly<Partial<Record<string, number>>> = {}): GrantTokenPricing[] {
  return symbols.map((sym) => {
    const t = (BASE_TOKENS as Record<string, { address: Address; decimals: number } | undefined>)[sym];
    if (!t) throw new GrantTokenUnknown(`pool token ${sym} is not a token this app knows (BASE_TOKENS) — refusing to size a keeper budget for it`);
    const aave = (market.reserves as Record<string, { priceUsd: number } | null | undefined>)[sym]?.priceUsd;
    // Audit wave 3, W3-MED-1: cbZEC has no Aave reserve, so a cbZEC/USDC position could never get a
    // keeper grant (its cbZEC line — the pool-direct callback's payment — could not be sized) and
    // the wizard's "grant it later" was a promise nothing could keep. A budget line is a CAP in the
    // token's own units, so the pool's own USDC price is an honest size for it when Aave has none.
    // RT-20261128-18: cbZEC's pool price is floored at ZEC/USD less 3 %, so a pushed pool cannot size an unbounded line;
    // RT-20261203-9: and capped at ZEC/USD, so a pool pushed UP cannot shrink the line either. With ZEC/USD unread it is
    // no price at all, and `grantTokenLimits` refuses the grant by name.
    // RT-20261128-18 (reopened by the triage verifier, 2f21f6f): cbZEC never takes a `market.reserves` price. Aave
    // lists no cbZEC, so a cbZEC "reserve" there is either the read RPC's invention (readMarket reads one for every
    // collateral symbol) or `marketForCollateral`'s row built from the lane's own oracle; neither is floored, and
    // either one outranked the floored pool price, so a 1e-8 USD answer sized an unbounded line. Only the bounded price.
    if (sym === "cbZEC") return { address: t.address, symbol: sym as TokenSymbol, decimals: t.decimals, priceUsd: boundCbZecPrice(poolImplied[sym], market.zecUsdAgreed) ?? NaN };
    const implied = poolImplied[sym];
    const priceUsd = sym === "USDC" ? 1 : Number.isFinite(aave) && (aave as number) > 0 ? (aave as number) : (implied ?? NaN);
    return { address: t.address, symbol: sym as TokenSymbol, decimals: t.decimals, priceUsd };
  });
}

/**
 * USD price of each pool's non-USDC token implied by the pool's own live price (USDC = $1), for
 * `grantPoolTokenPricing` when Aave has no reserve for the token (W3-MED-1). Read from `slot0`,
 * `token0`, `token1` and the token's `decimals`; a pool that cannot be read contributes nothing,
 * and the grant sizing then refuses that token by name as before — never a guessed line.
 */
export async function poolImpliedUsdPrices(read: ReadClient, pools: readonly { poolAddress: Address; token0: string; token1: string }[]): Promise<Partial<Record<string, number>>> {
  const out: Partial<Record<string, number>> = {};
  for (const p of pools) {
    const nonUsdc = p.token0 === "USDC" ? p.token1 : p.token1 === "USDC" ? p.token0 : null;
    if (!nonUsdc || out[nonUsdc] !== undefined) continue;
    const tok = (BASE_TOKENS as Record<string, { address: Address; decimals: number } | undefined>)[nonUsdc];
    if (!tok) continue;
    const [slot0, t0] = await safeMulticall(read, [
      { address: p.poolAddress, abi: AERODROME_CLPOOL_ABI, functionName: "slot0" },
      { address: p.poolAddress, abi: AERODROME_CLPOOL_ABI, functionName: "token0" },
    ]);
    if (!Array.isArray(slot0) || typeof slot0[0] !== "bigint" || slot0[0] <= 0n || typeof t0 !== "string") continue;
    const usdcIsToken0 = t0.toLowerCase() === BASE_TOKENS.USDC.address.toLowerCase();
    const p01 = priceFromSqrtPriceX96(slot0[0] as bigint, usdcIsToken0 ? BASE_TOKENS.USDC.decimals : tok.decimals, usdcIsToken0 ? tok.decimals : BASE_TOKENS.USDC.decimals);
    const price = usdcIsToken0 ? (p01 > 0 ? 1 / p01 : NaN) : p01;
    if (Number.isFinite(price) && price > 0) out[nonUsdc] = price;
  }
  return out;
}

/**
 * cbZEC's price for the keeper's budget lines (founder answers e and e', 2026-11-27): the LOWER of the Morpho
 * market's oracle (read through the pinned lane) and the Aero USDC/cbZEC pool's live spot. A lower price sizes a
 * larger cbZEC line, so the keeper can always sell enough to repay; the founder chose the live spot knowing a
 * one-block push on the pool can widen that line until the next re-grant. Either price missing refuses by name.
 * RT-20261128-18: the answer is floored at `cbZecPriceFloorUsd(zecUsd)` and refused when there is no floor. Callers
 * pass the market read's `zecUsdAgreed` (`agreedZecUsd`): Chainlink ZEC/USD only when the yield service agrees with it.
 * RT-20261203-9: `boundCbZecPrice` also caps the answer at ZEC/USD, so both the collateral-path price and the
 * pool-token line stay in the same [ZEC/USD − 3 %, ZEC/USD] band.
 */
export async function cbZecGrantPriceUsd(read: ReadClient, opts: { registry: Address; pins: CbzecPins; zecUsd: number | null }): Promise<number | Error> {
  // RT-20261128-9: priced for an EXISTING loan — the pinned venue and market, not the open-only gates (a venue change
  // pending, or the registry now naming another venue, must not stop a grant renewal on a loan already open).
  const price1e36 = await readCbZecPinnedOraclePrice(read, { registry: opts.registry, pins: opts.pins });
  if (price1e36 instanceof Error) return new Error(`cbZEC's market price could not be read (${price1e36.message})`);
  const oracle = cbZecOracleUsd(price1e36);
  const pool = AERO_DEX.pools.USDC_cbZEC;
  let spot: number | undefined;
  try {
    spot = (await poolImpliedUsdPrices(read, [{ poolAddress: pool.address as Address, token0: "USDC", token1: "cbZEC" }])).cbZEC;
  } catch {
    spot = undefined;
  }
  if (!(typeof spot === "number" && Number.isFinite(spot) && spot > 0)) return new Error("the Aero USDC/cbZEC pool's price could not be read");
  if (!(Number.isFinite(oracle) && oracle > 0)) return new Error("cbZEC's market price could not be read");
  // RT-20261128-18: never under ZEC/USD less 3 % — a read RPC answering a near-zero oracle and a pushed spot would
  // otherwise size a line with no ceiling. ZEC/USD unread: the line cannot be bounded, so it is refused by name.
  const bounded = boundCbZecPrice(Math.min(oracle, spot), opts.zecUsd);
  if (cbZecPriceFloorUsd(opts.zecUsd) === null || bounded === undefined) return new Error("ZEC's price could not be read, so cbZEC's keeper line cannot be bounded");
  return bounded;
}

/**
 * Does sizing a keeper grant need cbZEC's price? When cbZEC is the collateral being sized, when the account holds
 * cbZEC, or when the live grant carries a cbZEC line: `mergeGrantLines` refuses a carried line with no cap, so a
 * mixed account (cbZEC beside cbBTC or WETH) could otherwise never re-grant (review of b9c207c, G2).
 */
export function cbZecCapNeeded(i: { collateral: string; held: readonly string[]; liveTokens: readonly string[] }): boolean {
  const cbzec = BASE_TOKENS.cbZEC.address.toLowerCase();
  return i.collateral === "cbZEC" || i.held.includes("cbZEC") || i.liveTokens.some((t) => t.toLowerCase() === cbzec);
}

/** Re-export so callers do not need to know where the deployment type lives. */
export type { Deployment };
