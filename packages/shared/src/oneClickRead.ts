/**
 * The 1Click readers' shared parsing helpers (bridge-in `nearIntents.ts`, bridge-out `nearIntentsExit.ts`).
 * Internal: not re-exported from the package index. Moved here unchanged from `nearIntents.ts` (Next up 20).
 */

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** Base58 → bytes, or null on any character outside the alphabet. */
export function base58Bytes(s: string): Uint8Array | null {
  let n = 0n;
  for (const ch of s) {
    const v = B58.indexOf(ch);
    if (v < 0) return null;
    n = n * 58n + BigInt(v);
  }
  const out: number[] = [];
  while (n > 0n) {
    out.unshift(Number(n % 256n));
    n /= 256n;
  }
  for (const ch of s) {
    if (ch !== "1") break;
    out.unshift(0);
  }
  return Uint8Array.from(out);
}

/** A positive integer amount in base units, as a canonical decimal string, or null. */
export function atomic(v: unknown): string | null {
  if (typeof v === "bigint") return v > 0n ? v.toString() : null;
  if (typeof v !== "string" || !/^[1-9][0-9]{0,30}$/.test(v)) return null;
  return v;
}

export const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/** A canonical non-negative integer string: "0", or no leading zero. */
export const digits = (v: unknown): v is string => typeof v === "string" && /^(0|[1-9][0-9]{0,39})$/.test(v);
/** An ISO date-time WITH a zone (Z or ±hh:mm). A zone-less string is read as local time by every engine, so it is refused. */
export const isoTime = (v: unknown): number | null =>
  typeof v === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/.test(v) && Number.isFinite(Date.parse(v)) ? Date.parse(v) : null;
/** A signature of the form the service returned in every read: `ed25519:` and 64 bytes in base58. */
export function isSignature(v: unknown): v is string {
  if (typeof v !== "string" || !v.startsWith("ed25519:") || v.length > 8 + 100) return false;
  const b = base58Bytes(v.slice(8));
  return b !== null && b.length === 64;
}

