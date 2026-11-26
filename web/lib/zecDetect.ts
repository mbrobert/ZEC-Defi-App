/**
 * Which ZEC the connected wallets hold, and which "where is your ZEC?" answer that suggests (master plan item 28,
 * founder 2026-11-26). Two forms can be read from a connected wallet: bridged ZEC on Solana (the pinned mint) and
 * cbZEC on Base (the pinned address). Native ZEC in a Zcash wallet and ZEC on an exchange cannot be read from a
 * browser, so those answers stay a question.
 *
 * The rules this file keeps:
 * - Only the pinned `assetRef` of a form ever counts, so a look-alike token never suggests a route.
 * - A wallet read as empty is listed last, never hidden: the holder may keep ZEC in a wallet not connected here.
 * - A read that failed, is loading, or is not available in this build is "unchecked", never "empty".
 * - Reads run in the browser against a public node and ask for no signature; nothing goes to Oilskin's servers.
 */
import { PublicKey } from "@solana/web3.js";
import { ZEC_FORMS, ZEC_ORIGINS, isGenuineZecAssetRef, type ZecForm, type ZecFormId, type ZecOrigin } from "@zyo/shared";

export type WalletReading =
  | { state: "not-connected" }
  | { state: "not-readable"; why: string }
  | { state: "loading" }
  | { state: "error" }
  | { state: "read"; units: bigint; address: string };

export interface ZecDetection {
  solana: WalletReading;
  base: WalletReading;
}

export type OriginStatus = "found" | "empty" | "unchecked";

export interface OriginView {
  origin: ZecOrigin;
  status: OriginStatus;
  /** The form a wallet on this origin holds; null for the origins nothing here can read. */
  form: ZecForm | null;
  formEnabled: boolean | null;
  /** Decimal amount, exact, set only when found. */
  amount: string | null;
  /** The wallet that was read, set when found or empty. */
  address: string | null;
}

/** The two origins a connected wallet can answer, and the form each one holds. */
export const DETECTABLE_ORIGINS: Readonly<Partial<Record<ZecOrigin, { form: ZecFormId; wallet: keyof ZecDetection }>>> = {
  solana: { form: "zec-solana-bridged", wallet: "solana" },
  base: { form: "cbzec-base", wallet: "base" },
};

/** Exact decimal rendering of token units: bigint arithmetic, trailing zeros trimmed. */
export function formatZecUnits(units: bigint, decimals: number): string {
  const neg = units < 0n;
  const abs = neg ? -units : units;
  const scale = 10n ** BigInt(decimals);
  const whole = abs / scale;
  const frac = (abs % scale).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${frac ? `.${frac}` : ""}`;
}

function viewOf(origin: ZecOrigin, d: ZecDetection): OriginView {
  const map = DETECTABLE_ORIGINS[origin];
  if (!map) return { origin, status: "unchecked", form: null, formEnabled: null, amount: null, address: null };
  const form = ZEC_FORMS[map.form];
  const r = d[map.wallet];
  if (r.state !== "read") return { origin, status: "unchecked", form, formEnabled: form.enabled, amount: null, address: null };
  if (r.units > 0n) return { origin, status: "found", form, formEnabled: form.enabled, amount: formatZecUnits(r.units, form.decimals), address: r.address };
  return { origin, status: "empty", form, formEnabled: form.enabled, amount: null, address: r.address };
}

/**
 * Every origin, in the order to show it: found first (a form usable today before a switched-off one), then the
 * origins not checked (in the question's own order), then wallets read as empty.
 */
export function originViews(d: ZecDetection): OriginView[] {
  const all = ZEC_ORIGINS.map((o) => viewOf(o, d));
  const rank = (v: OriginView) => (v.status === "found" ? (v.formEnabled ? 0 : 1) : v.status === "unchecked" ? 2 : 3);
  return all.map((v, i) => ({ v, i })).sort((a, b) => rank(a.v) - rank(b.v) || a.i - b.i).map((x) => x.v);
}

/** The answer to preselect: the first origin where ZEC was found, or null when none was. */
export function suggestedOrigin(d: ZecDetection): ZecOrigin | null {
  const first = originViews(d)[0];
  return first && first.status === "found" ? first.origin : null;
}

// ---------------------------------------------------------------------------
// The two reads. Each takes the narrowest client it needs, so tests pass a fake.
// ---------------------------------------------------------------------------

interface ParsedTokenAccounts {
  value: ReadonlyArray<{ account: { data: unknown } }>;
}
export interface SolanaTokenReader {
  getParsedTokenAccountsByOwner(owner: PublicKey, filter: { mint: PublicKey }): Promise<ParsedTokenAccounts>;
}

/** The wallet's ZEC on Solana: every token account of the pinned mint, summed. Anything malformed fails the read. */
export async function readSolanaZecUnits(conn: SolanaTokenReader, owner: PublicKey): Promise<bigint> {
  const form = ZEC_FORMS["zec-solana-bridged"];
  const res = await conn.getParsedTokenAccountsByOwner(owner, { mint: new PublicKey(form.assetRef) });
  let total = 0n;
  for (const { account } of res.value) {
    const info = (account.data as { parsed?: { info?: { mint?: unknown; tokenAmount?: { amount?: unknown } } } })?.parsed?.info;
    // The node was asked for one mint; anything else it returns is not counted.
    if (!isGenuineZecAssetRef(form, info?.mint)) continue;
    const amount = info?.tokenAmount?.amount;
    if (typeof amount !== "string" || !/^[0-9]+$/.test(amount)) throw new Error("unreadable token amount");
    total += BigInt(amount);
  }
  return total;
}

export interface CbZecReader {
  readContract(p: { address: `0x${string}`; abi: typeof BALANCE_OF_ABI; functionName: "balanceOf"; args: readonly [`0x${string}`] }): Promise<unknown>;
}
export const BALANCE_OF_ABI = [
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "owner", type: "address" }], outputs: [{ name: "", type: "uint256" }] },
] as const;

/** The wallet's cbZEC on Base, read from the pinned address only (Base mainnet; the caller checks the chain). */
export async function readCbZecUnits(client: CbZecReader, owner: string): Promise<bigint> {
  const form = ZEC_FORMS["cbzec-base"];
  const v = await client.readContract({ address: form.assetRef as `0x${string}`, abi: BALANCE_OF_ABI, functionName: "balanceOf", args: [owner as `0x${string}`] });
  if (typeof v !== "bigint") throw new Error("unreadable cbZEC balance");
  return v;
}
