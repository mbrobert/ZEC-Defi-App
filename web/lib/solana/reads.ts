/**
 * Chain reads for the Solana surfaces: the user's Oilskin Account, its Kamino obligation, its token accounts and
 * the keeper's grant — decoded at the byte offsets the keeper uses (agent/src/solana/layouts.ts; verified against
 * klend-sdk 12.0.0 and a mainnet capture, VERIFIED-SOLANA-FACTS.md Addendum 2). No Buffer: DataView on Uint8Array.
 */
import { PublicKey, type Connection } from "@solana/web3.js";
import { accountPda, ata, grantPda, obligationPda, PK } from "./addresses";
import { OILSKIN_SOLANA_IDL } from "./idl.generated";

export const USER_ACCOUNT_LEN = 154;
/**
 * 8 (discriminator) + 32 account + 32 keeper + 1 bump + 1 version + 8 × 8 (epoch, expiry, period, period start, the
 * four budgets) + 2 slippage + 1 rungs + 32 `_reserved` = 173. Until 2026-09-20 this said 165 — the reserved tail
 * counted as 24 — so the first grant ever read from a live program (the signed-path test on localnet) was refused
 * as "173 bytes or wrong discriminator", and a real user's position page would have failed the same way. The IDL
 * seam test now derives both account sizes from the committed IDL's types and pins these constants to them.
 */
export const GRANT_LEN = 173;
export const OBLIGATION_LEN = 3344;
export const RESERVE_LEN = 8624;
export const TOKEN_ACCOUNT_LEN = 165;
export const SF_ONE = 1n << 60n;

const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);
export const u64 = (b: Uint8Array, o: number): bigint => view(b).getBigUint64(o, true);
export const i64 = (b: Uint8Array, o: number): bigint => view(b).getBigInt64(o, true);
export const u128 = (b: Uint8Array, o: number): bigint => u64(b, o) + (u64(b, o + 8) << 64n);
export const u256 = (b: Uint8Array, o: number): bigint => u128(b, o) + (u128(b, o + 16) << 128n);
const pubkeyAt = (b: Uint8Array, o: number): PublicKey => new PublicKey(b.subarray(o, o + 32));
const hasDisc = (b: Uint8Array, d: readonly number[]): boolean => d.every((x, i) => b[i] === x);

export class SolanaDecodeError extends Error {
  constructor(what: string, detail: string) {
    super(`${what}: ${detail}`);
    this.name = "SolanaDecodeError";
  }
}

export interface UserAccountView {
  owner: PublicKey;
  bump: number;
  version: number;
  grantEpoch: bigint;
  obligation: PublicKey;
  createdSlot: bigint;
}
export function decodeUserAccount(b: Uint8Array): UserAccountView {
  if (b.length !== USER_ACCOUNT_LEN || !hasDisc(b, OILSKIN_SOLANA_IDL.accounts.UserAccount)) throw new SolanaDecodeError("UserAccount", `${b.length} bytes or wrong discriminator`);
  return { owner: pubkeyAt(b, 8), bump: b[40], version: b[41], grantEpoch: u64(b, 42), obligation: pubkeyAt(b, 50), createdSlot: u64(b, 82) };
}

export interface GrantView {
  account: PublicKey;
  keeper: PublicKey;
  version: number;
  epoch: bigint;
  expiryTs: bigint;
  periodSecs: bigint;
  periodStartTs: bigint;
  repayUsdcPerPeriod: bigint;
  repayUsdcSpent: bigint;
  sellZecPerPeriod: bigint;
  sellZecSpent: bigint;
  maxSellSlippageBps: number;
  allowedRungs: number;
}
export function decodeGrant(b: Uint8Array): GrantView {
  if (b.length !== GRANT_LEN || !hasDisc(b, OILSKIN_SOLANA_IDL.accounts.Grant)) throw new SolanaDecodeError("Grant", `${b.length} bytes or wrong discriminator`);
  let o = 8;
  const account = pubkeyAt(b, o);
  o += 32;
  const keeper = pubkeyAt(b, o);
  o += 32;
  o += 1; // bump
  const version = b[o];
  o += 1;
  const epoch = u64(b, o);
  o += 8;
  const expiryTs = i64(b, o);
  o += 8;
  const periodSecs = u64(b, o);
  o += 8;
  const periodStartTs = i64(b, o);
  o += 8;
  const repayUsdcPerPeriod = u64(b, o);
  o += 8;
  const repayUsdcSpent = u64(b, o);
  o += 8;
  const sellZecPerPeriod = u64(b, o);
  o += 8;
  const sellZecSpent = u64(b, o);
  o += 8;
  const maxSellSlippageBps = view(b).getUint16(o, true);
  o += 2;
  const allowedRungs = b[o];
  return { account, keeper, version, epoch, expiryTs, periodSecs, periodStartTs, repayUsdcPerPeriod, repayUsdcSpent, sellZecPerPeriod, sellZecSpent, maxSellSlippageBps, allowedRungs };
}
/** What is left in the grant's current period; `live` needs the epoch the Account carries and a chain time. */
export function grantRemaining(g: GrantView, accountEpoch: bigint, nowS: bigint): { live: boolean; repayLeft: bigint; sellLeft: bigint; rolled: boolean } {
  const live = g.expiryTs !== 0n && g.epoch === accountEpoch && nowS < g.expiryTs;
  const rolled = nowS >= g.periodStartTs + g.periodSecs;
  const repaySpent = rolled ? 0n : g.repayUsdcSpent;
  const sellSpent = rolled ? 0n : g.sellZecSpent;
  return { live, rolled, repayLeft: g.repayUsdcPerPeriod > repaySpent ? g.repayUsdcPerPeriod - repaySpent : 0n, sellLeft: g.sellZecPerPeriod > sellSpent ? g.sellZecPerPeriod - sellSpent : 0n };
}

/** klend `Obligation`: the ZEC deposit (cTokens) and the USDC debt, plus the health numbers the last refresh cached. */
export interface ObligationView {
  slot: bigint;
  stale: boolean;
  owner: PublicKey;
  zecDepositedCtokens: bigint;
  usdcBorrowedUnits: bigint;
  /** The USDC borrow's debt as cached at the obligation's last refresh, scaled 2^60 (`borrowed_amount_sf`). */
  usdcBorrowedSf: bigint;
  /** The reserve's cumulative borrow rate the obligation last accrued to, scaled 2^60 (borrow element +32). */
  usdcBorrowCumRateSf: bigint;
  depositedValueSf: bigint;
  borrowFactorAdjustedDebtValueSf: bigint;
  unhealthyBorrowValueSf: bigint;
  hasDebt: boolean;
  /** unhealthy ÷ adjusted debt as cached at `slot`; null without debt. */
  cachedHf: number | null;
}
const OBLIGATION_DISC = [168, 206, 141, 106, 88, 76, 172, 167]; // sha256("account:Obligation")[..8], asserted by test/solana-reads.test.ts
export function decodeObligation(b: Uint8Array): ObligationView {
  if (b.length !== OBLIGATION_LEN || !hasDisc(b, OBLIGATION_DISC)) throw new SolanaDecodeError("Obligation", `${b.length} bytes or wrong discriminator`);
  let zecDepositedCtokens = 0n;
  for (let i = 0; i < 8; i++) {
    const base = 96 + i * 136;
    if (pubkeyAt(b, base).equals(PK.zecReserve)) zecDepositedCtokens = u64(b, base + 32);
  }
  let usdcBorrowedSf = 0n;
  let usdcBorrowCumRateSf = 0n;
  for (let i = 0; i < 5; i++) {
    const base = 1208 + i * 200;
    if (pubkeyAt(b, base).equals(PK.usdcReserve)) {
      usdcBorrowedSf = u128(b, base + 88);
      // cumulative_borrow_rate_bsf @ +32: a BigFraction, four u64 limbs scaled 2^60 (kamino.rs; facts Addendum 7)
      usdcBorrowCumRateSf = u256(b, base + 32);
    }
  }
  const bfDebt = u128(b, 2208);
  const unhealthy = u128(b, 2256);
  return {
    slot: u64(b, 16),
    stale: b[24] !== 0,
    owner: pubkeyAt(b, 64),
    zecDepositedCtokens,
    usdcBorrowedUnits: usdcBorrowedSf / SF_ONE,
    usdcBorrowedSf,
    usdcBorrowCumRateSf,
    depositedValueSf: u128(b, 1192),
    borrowFactorAdjustedDebtValueSf: bfDebt,
    unhealthyBorrowValueSf: unhealthy,
    hasDebt: b[2287] !== 0,
    cachedHf: bfDebt === 0n ? null : Number((unhealthy * 10_000n) / bfDebt) / 10_000,
  };
}

/**
 * The ZEC reserve's cToken exchange rate inputs (offsets: available 224, borrowedSf 232, cToken supply 2592, and klend's
 * accumulated protocol / referrer and pending referrer fees at 344 / 360 / 376, × 2^60 — RT-20261127-14).
 */
export interface ReserveExchange {
  availableUnits: bigint;
  borrowedUnits: bigint;
  collateralTotalSupply: bigint;
  /** The three fee totals, in base units (not the cToken holders'); absent = 0. */
  feeUnits?: bigint;
}
export function decodeReserveExchange(b: Uint8Array): ReserveExchange {
  if (b.length !== RESERVE_LEN) throw new SolanaDecodeError("Reserve", `${b.length} bytes`);
  return { availableUnits: u64(b, 224), borrowedUnits: u128(b, 232) / SF_ONE, collateralTotalSupply: u64(b, 2592), feeUnits: (u128(b, 344) + u128(b, 360) + u128(b, 376)) / SF_ONE };
}
/** klend `Reserve.liquidity.cumulative_borrow_rate_bsf` at 296 (four u64 limbs, 2^60): read 2026-11-22, facts Addendum 7. */
export function decodeReserveBorrowRate(b: Uint8Array): bigint {
  if (b.length !== RESERVE_LEN) throw new SolanaDecodeError("Reserve", `${b.length} bytes`);
  return u256(b, 296);
}

/**
 * The USDC a close must find in the account, in base units, rounded UP (AUDIT-2026-11-16 W-B). The obligation's
 * debt is cached at its last refresh; klend accrues it to the reserve's cumulative borrow rate only when the
 * close refreshes it — so a position untouched for a while owes more than the cached figure, and a top-up sized
 * from the cache made `close_position` revert `InsufficientUsdcToClose` every time. Accrued here to the rate the
 * reserve has already reached; what accrues after the reserve's own last update is the caller's margin.
 */
export function accruedDebtUnits(borrowedSf: bigint, obligationRateSf: bigint, reserveRateSf: bigint | null): bigint {
  if (borrowedSf <= 0n) return 0n;
  const grown = reserveRateSf !== null && obligationRateSf > 0n && reserveRateSf > obligationRateSf ? (borrowedSf * reserveRateSf + obligationRateSf - 1n) / obligationRateSf : borrowedSf;
  return (grown + SF_ONE - 1n) / SF_ONE;
}

/** klend's rate: (available + borrowed − accumulated fees) ÷ cToken supply (klend `total_supply`; RT-20261127-14). */
export function ctokensToLiquidity(ctokens: bigint, r: ReserveExchange): bigint {
  const total = r.availableUnits + r.borrowedUnits - (r.feeUnits ?? 0n);
  if (total <= 0n || r.collateralTotalSupply === 0n) return ctokens;
  return (ctokens * total) / r.collateralTotalSupply;
}

/** SPL Token account: amount at 64, delegate Option<Pubkey> at 72 (u32 tag + 32), delegatedAmount at 121. */
export interface TokenAccountView {
  amount: bigint;
  delegate: PublicKey | null;
  delegatedAmount: bigint;
}
export function decodeTokenAccount(b: Uint8Array | null | undefined): TokenAccountView {
  if (!b || b.length < TOKEN_ACCOUNT_LEN) return { amount: 0n, delegate: null, delegatedAmount: 0n };
  const hasDelegate = view(b).getUint32(72, true) === 1;
  return { amount: u64(b, 64), delegate: hasDelegate ? pubkeyAt(b, 76) : null, delegatedAmount: u64(b, 121) };
}

export interface SolanaPosition {
  owner: PublicKey;
  account: PublicKey;
  exists: boolean;
  user: UserAccountView | null;
  obligation: ObligationView | null;
  /** ZEC the obligation holds, in liquidity units (cTokens × the reserve's exchange rate). */
  collateralZecUnits: bigint;
  debtUsdcUnits: bigint;
  /** The debt accrued to the USDC reserve's cumulative rate, rounded up — what a close must cover (W-B). */
  debtUsdcAccruedUnits: bigint;
  accountZec: TokenAccountView;
  accountUsdc: TokenAccountView;
  walletZec: TokenAccountView;
  walletUsdc: TokenAccountView;
  grant: GrantView | null;
  readSlot: number;
}

/** One `getMultipleAccountsInfo` for everything the position page and the wizard need to know about `owner`. */
export async function readSolanaPosition(conn: Connection, programId: PublicKey, owner: PublicKey, keeper: PublicKey | null, opts: { minContextSlot?: number } = {}): Promise<SolanaPosition> {
  const account = accountPda(programId, owner);
  const obligation = obligationPda(account);
  const keys = [account, obligation, ata(account, PK.zecMint), ata(account, PK.usdcMint), ata(owner, PK.zecMint), ata(owner, PK.usdcMint), PK.zecReserve, PK.usdcReserve, ...(keeper ? [grantPda(programId, account, keeper)] : [])];
  // `minContextSlot` (RT-20261128-2): a read that must not come from a node behind the slot a step's expiry was seen at.
  const { context, value } = await conn.getMultipleAccountsInfoAndContext(keys, opts.minContextSlot !== undefined ? { commitment: "confirmed", minContextSlot: opts.minContextSlot } : "confirmed");
  const [acct, ob, aZec, aUsdc, wZec, wUsdc, reserve, usdcReserve, grant] = value;
  const user = acct && acct.owner.equals(programId) ? decodeUserAccount(acct.data) : null;
  const obligationView = ob && ob.owner.equals(PK.klend) ? decodeObligation(ob.data) : null;
  if (obligationView && !obligationView.owner.equals(account)) throw new SolanaDecodeError("Obligation", "not owned by the Account PDA");
  const exchange = reserve && reserve.owner.equals(PK.klend) ? decodeReserveExchange(reserve.data) : null;
  const collateralZecUnits = obligationView && exchange ? ctokensToLiquidity(obligationView.zecDepositedCtokens, exchange) : (obligationView?.zecDepositedCtokens ?? 0n);
  return {
    owner,
    account,
    exists: user !== null,
    user,
    obligation: obligationView,
    collateralZecUnits,
    debtUsdcUnits: obligationView?.usdcBorrowedUnits ?? 0n,
    debtUsdcAccruedUnits: obligationView ? accruedDebtUnits(obligationView.usdcBorrowedSf, obligationView.usdcBorrowCumRateSf, usdcReserve && usdcReserve.owner.equals(PK.klend) ? decodeReserveBorrowRate(usdcReserve.data) : null) : 0n,
    accountZec: decodeTokenAccount(aZec?.data),
    accountUsdc: decodeTokenAccount(aUsdc?.data),
    walletZec: decodeTokenAccount(wZec?.data),
    walletUsdc: decodeTokenAccount(wUsdc?.data),
    grant: grant && grant.owner.equals(programId) ? decodeGrant(grant.data) : null,
    readSlot: context.slot,
  };
}

/** Scope's `OraclePrices` account: a 40-byte header, then 56-byte dated prices (agent/src/solana/layouts.ts, `decodeScopeEntry`). */
export const SCOPE_PRICES_LEN = 28712;
export interface ScopePrice {
  priceUsd: number;
  /** Chain time of the entry's last update, seconds. */
  unixTimestamp: number;
}

/**
 * One entry of Scope's price table, or null when the bytes are not an `OraclePrices` account or the entry is
 * unusable (zero value, an exponent no price has). The same offsets the keeper and the program read.
 */
export function decodeScopePrice(b: Uint8Array | null | undefined, index: number): ScopePrice | null {
  if (!b || b.length !== SCOPE_PRICES_LEN || !Number.isInteger(index) || index < 0) return null;
  const o = 40 + index * 56;
  if (o + 56 > b.length) return null;
  const value = u64(b, o);
  const exp = u64(b, o + 8);
  const ts = u64(b, o + 24);
  if (value === 0n || exp > 18n) return null;
  const priceUsd = Number(value) / 10 ** Number(exp);
  if (!Number.isFinite(priceUsd) || !(priceUsd > 0)) return null;
  return { priceUsd, unixTimestamp: Number(ts) };
}

/**
 * The ZEC price straight from Scope through the wallet's own RPC — a second source for the number the yield
 * service reports, so that a service that lies about the price is caught before a loan is sized from it
 * (AUDIT-2026-11-22, web pass: "prices come from the yield service and are trusted"). Null when unreadable.
 */
export async function readZecScopePrice(conn: Connection): Promise<ScopePrice | null> {
  // RT-20261127-2: the feed and index the ZEC reserve's own config names, never shared's dated constant.
  const reserve = await conn.getAccountInfo(PK.zecReserve, "confirmed");
  if (!reserve || !reserve.owner.equals(PK.klend)) return null;
  const source = scopeSourceAt(reserve.data);
  if (!source) return null;
  const info = await conn.getAccountInfo(source.feed, "confirmed");
  if (!info || !info.owner.equals(PK.scope)) return null;
  return decodeScopePrice(info.data, source.index);
}

/**
 * What Kamino's own price check (klend `utils/prices/checks.rs`, `get_validated_price`) reads from a reserve's
 * `config.tokenInfo` (VERIFIED-SOLANA-FACTS: offsets, and "klend's price checks, read 2026-12-02"): the heuristic band
 * (`lower` / `upper` at 5064 / 5072, scaled by 10^`exp` at 5080; 0 = no bound on that side), the largest TWAP divergence
 * (5088, bps; 0 = no TWAP configured), the oldest TWAP (5104, s) and the single Scope TWAP index (`twapChain`, 5152).
 * Null when the reserve names no single-link TWAP chain or an exponent no price has.
 */
export interface ReserveTokenChecks {
  twapIndex: number;
  heuristicLowUsd: number;
  heuristicHighUsd: number;
  maxTwapDivergenceBps: number;
  maxAgeTwapS: number;
}
export function reserveTokenChecksAt(data: Uint8Array): ReserveTokenChecks | null {
  if (data.length !== RESERVE_LEN) return null;
  const exp = u64(data, 5080);
  if (exp > 18n) return null;
  const view = new DataView(data.buffer, data.byteOffset + 5152, 8);
  const chain = [0, 1, 2, 3].map((i) => view.getUint16(2 * i, true));
  if (chain[0] === 0xffff || chain.slice(1).some((x) => x !== 0xffff)) return null;
  const scale = 10 ** Number(exp);
  return {
    twapIndex: chain[0]!,
    heuristicLowUsd: Number(u64(data, 5064)) / scale,
    heuristicHighUsd: Number(u64(data, 5072)) / scale,
    maxTwapDivergenceBps: Number(u64(data, 5088)),
    maxAgeTwapS: Number(u64(data, 5104)),
  };
}

/** Scope's ZEC price with its TWAP and the ZEC reserve's own checks, for a check that must not trust the price alone. */
export interface ScopeCheckedPrice extends ScopePrice, Omit<ReserveTokenChecks, "twapIndex"> {
  twapUsd: number;
  twapUnixTimestamp: number;
}

/**
 * Scope's ZEC price AND its TWAP, with the ZEC reserve's own heuristic band and TWAP limits, all read from the chain
 * through the wallet's RPC (RT-20261129-6). The bridge-out checks a quote against this (`exitReferenceUsd`,
 * web/lib/exit.ts), so a single fresh outlier is not trusted the way `readZecScopePrice` trusts it. Null when any part
 * is unreadable.
 */
export async function readZecScopeCheckedPrice(conn: Connection): Promise<ScopeCheckedPrice | null> {
  const reserve = await conn.getAccountInfo(PK.zecReserve, "confirmed");
  if (!reserve || !reserve.owner.equals(PK.klend)) return null;
  const source = scopeSourceAt(reserve.data);
  const checks = reserveTokenChecksAt(reserve.data);
  if (!source || !checks) return null;
  const info = await conn.getAccountInfo(source.feed, "confirmed");
  if (!info || !info.owner.equals(PK.scope)) return null;
  const price = decodeScopePrice(info.data, source.index);
  const twap = decodeScopePrice(info.data, checks.twapIndex);
  if (!price || !twap) return null;
  const { twapIndex: _twapIndex, ...limits } = checks;
  return { ...price, twapUsd: twap.priceUsd, twapUnixTimestamp: twap.unixTimestamp, ...limits };
}

/**
 * The Scope feed and single price index a reserve's config names (VERIFIED-SOLANA-FACTS Addendum 10: feed at 5112,
 * chain u16×4 at 5144). Null when the reserve names no Scope feed (`nu11…` or the zero key) or a multi-link chain.
 */
export function scopeSourceAt(data: Uint8Array): { feed: PublicKey; index: number } | null {
  if (data.length !== RESERVE_LEN) return null;
  const feed = new PublicKey(data.subarray(5112, 5144));
  if (feed.equals(PublicKey.default) || feed.toBase58() === "nu11111111111111111111111111111111111111111") return null;
  const view = new DataView(data.buffer, data.byteOffset + 5144, 8);
  const chain = [0, 1, 2, 3].map((i) => view.getUint16(2 * i, true));
  if (chain[0] === 0xffff || chain.slice(1).some((x) => x !== 0xffff)) return null;
  return { feed, index: chain[0]! };
}
