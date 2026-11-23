/**
 * Zcash address decoding — checksum and structure, read from the primary sources.
 *
 * WHY THIS EXISTS
 *
 * Door 1 (`zecExit.ts`) sends a user's USDC out as native ZEC (Zcash's coin) to an address they
 * paste; Door 2's bridge-in takes a Zcash refund address. In both, the wallet that signs is an EVM or
 * Solana wallet: it signs a USDC transfer to a deposit address and never sees the Zcash address, so
 * nothing in the signing path checks that address's checksum. A typo there is caught here or not
 * at all. Until 2026-11-22 this codebase read only the first two characters (`zecAddressShape`,
 * removed); this module decodes the whole string.
 *
 * WHAT IS CHECKED (sources and dates in `docs/ZEC-ROUTES-PARTIAL-2026-11-22.md`, "Zcash address
 * formats")
 *
 * - Transparent P2PKH and P2SH (`t1…`, `t3…`; testnet `tm…`, `t2…`): Base58Check with the double
 *   SHA-256 checksum, the exact two-byte version prefix, a 20-byte hash. For these two kinds that IS
 *   full validation — the payload is a hash, any 20 bytes are a well-formed address.
 * - Sapling (`zs1…`): Bech32 (not Bech32m, ZIP 173), the exact human-readable part, 43 bytes.
 * - Unified (`u1…`, ZIP 316): Bech32m with no length limit, F4Jumble undone, the 16-byte padding
 *   checked, every receiver's typecode, length and order, at least one shielded receiver, never both
 *   transparent kinds.
 * - TEX (`tex1…`, ZIP 320): Bech32m, a 20-byte P2PKH hash.
 * - Sprout (`zc…`): recognised so it can be named and refused; no wallet can still send to it.
 *
 * WHAT IS NOT CHECKED, AND WHY THAT IS STATED RATHER THAN HIDDEN
 *
 * A shielded receiver also carries a curve point (Jubjub for Sapling, Pallas for Orchard), and the
 * protocol says an address whose point does not decode, or is the identity, is invalid. Checking
 * that needs curve arithmetic this module does not do. So for a Sapling or unified address `ok`
 * means "the checksum and the structure are right", which catches every typo Bech32 is designed to
 * catch, but not a deliberately crafted string. That gap does not reach money today: the only route
 * Oilskin offers (NEAR Intents) pays out to transparent addresses only, so `zecExit.ts` refuses every
 * shielded address however well it decodes.
 *
 * No network, no rate, no fee: decoding is pure, and runs the same in the browser, the yield
 * service and tests.
 */

import { sha256 } from "@noble/hashes/sha2";
import { blake2b } from "@noble/hashes/blake2b";

export type ZcashNetwork = "mainnet" | "testnet";

export type ZcashAddressKind =
  /** Transparent, pay-to-public-key-hash (`t1…`). */
  | "p2pkh"
  /** Transparent, pay-to-script-hash (`t3…`). */
  | "p2sh"
  /** Shielded, Sapling (`zs1…`). */
  | "sapling"
  /** ZIP 316 unified address (`u1…`): one or more receivers in one string. */
  | "unified"
  /** ZIP 320 transparent-source-only address (`tex1…`). */
  | "tex"
  /** Shielded, Sprout (`zc…`). Recognised only to be refused. */
  | "sprout";

/** ZIP 316 receiver typecodes this module knows. Any other typecode is carried as a number. */
export const UA_TYPECODE = { p2pkh: 0x00, p2sh: 0x01, sapling: 0x02, orchard: 0x03 } as const;

export type ZcashAddressFault =
  /** Not a string, or empty after trimming. */
  | "empty"
  /** Characters no Zcash encoding uses, or a mixed-case Bech32 string. */
  | "bad-characters"
  /** Decodes as nothing Zcash defines: unknown prefix or human-readable part. */
  | "unknown-format"
  /** The checksum does not match: almost always a typo. */
  | "bad-checksum"
  /** Right format, wrong number of bytes. */
  | "bad-length"
  /** A unified address whose F4Jumble padding is wrong — it was built for another network or corrupted. */
  | "bad-padding"
  /** A unified address whose receivers break ZIP 316's rules. */
  | "bad-receivers"
  /** A regtest address: valid only on a developer's local chain. */
  | "regtest";

export type ZcashAddress =
  | {
      ok: true;
      kind: ZcashAddressKind;
      network: ZcashNetwork;
      /** The string as decoded: trimmed, and lower-cased for the Bech32 kinds. */
      address: string;
      /** For a unified address: the typecodes of its receivers (metadata items left out), ascending. */
      receivers?: readonly number[];
      /** For a unified address: ZIP 316 Revision 0 (`u1…`, Active) or 2 (`zu1…`/`tu1…`, Draft). */
      revision?: 0 | 2;
    }
  | { ok: false; fault: ZcashAddressFault };

// ---------------------------------------------------------------------------
// Base58Check (transparent and Sprout)
// ---------------------------------------------------------------------------

const B58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const B58_INDEX: Record<string, number> = Object.fromEntries([...B58_ALPHABET].map((c, i) => [c, i]));

/** Base58 → bytes, or null on a character outside the alphabet. Leading '1's are leading zero bytes. */
function base58Decode(s: string): Uint8Array | null {
  let zeros = 0;
  while (zeros < s.length && s[zeros] === "1") zeros++;
  let n = 0n;
  for (const c of s) {
    const v = B58_INDEX[c];
    if (v === undefined || !Object.prototype.hasOwnProperty.call(B58_INDEX, c)) return null;
    n = n * 58n + BigInt(v);
  }
  const body: number[] = [];
  while (n > 0n) {
    body.push(Number(n & 0xffn));
    n >>= 8n;
  }
  body.reverse();
  const out = new Uint8Array(zeros + body.length);
  out.set(body, zeros);
  return out;
}

/** Two-byte Base58Check version prefixes (protocol spec §5.6; zcashd `chainparams.cpp`). */
const BASE58_PREFIXES: readonly { prefix: readonly [number, number]; kind: "p2pkh" | "p2sh" | "sprout"; network: ZcashNetwork; payload: number }[] = [
  { prefix: [0x1c, 0xb8], kind: "p2pkh", network: "mainnet", payload: 20 },
  { prefix: [0x1c, 0xbd], kind: "p2sh", network: "mainnet", payload: 20 },
  { prefix: [0x1d, 0x25], kind: "p2pkh", network: "testnet", payload: 20 },
  { prefix: [0x1c, 0xba], kind: "p2sh", network: "testnet", payload: 20 },
  { prefix: [0x16, 0x9a], kind: "sprout", network: "mainnet", payload: 64 },
  { prefix: [0x16, 0xb6], kind: "sprout", network: "testnet", payload: 64 },
];

function decodeBase58Check(s: string): ZcashAddress {
  const raw = base58Decode(s);
  if (!raw) return { ok: false, fault: "bad-characters" };
  if (raw.length < 6) return { ok: false, fault: "bad-length" };
  const payload = raw.subarray(0, raw.length - 4);
  const check = raw.subarray(raw.length - 4);
  const digest = sha256(sha256(payload));
  for (let i = 0; i < 4; i++) if (digest[i] !== check[i]) return { ok: false, fault: "bad-checksum" };
  const hit = BASE58_PREFIXES.find((p) => payload[0] === p.prefix[0] && payload[1] === p.prefix[1]);
  if (!hit) return { ok: false, fault: "unknown-format" };
  if (payload.length !== 2 + hit.payload) return { ok: false, fault: "bad-length" };
  return { ok: true, kind: hit.kind, network: hit.network, address: s };
}

// ---------------------------------------------------------------------------
// Bech32 / Bech32m (BIP 173 / BIP 350, without BIP 173's 90-character limit — ZIP 173)
// ---------------------------------------------------------------------------

const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const BECH32_INDEX: Record<string, number> = Object.fromEntries([...BECH32_CHARSET].map((c, i) => [c, i]));
const BECH32_CONST = 1;
const BECH32M_CONST = 0x2bc830a3;
const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function polymod(values: readonly number[]): number {
  let chk = 1;
  for (const v of values) {
    const b = chk >>> 25;
    chk = (((chk & 0x1ffffff) << 5) ^ v) >>> 0;
    for (let i = 0; i < 5; i++) if ((b >>> i) & 1) chk = (chk ^ GEN[i]) >>> 0;
  }
  return chk;
}

function hrpExpand(hrp: string): number[] {
  const out: number[] = [];
  for (const c of hrp) out.push(c.charCodeAt(0) >> 5);
  out.push(0);
  for (const c of hrp) out.push(c.charCodeAt(0) & 31);
  return out;
}

type Bech32Decoded = { hrp: string; data: number[]; variant: "bech32" | "bech32m" } | { fault: ZcashAddressFault };

/** Split and checksum a Bech32 or Bech32m string. Never applies a length limit (ZIP 173). */
function bech32Decode(input: string): Bech32Decoded {
  const lower = input.toLowerCase();
  if (lower !== input && input.toUpperCase() !== input) return { fault: "bad-characters" }; // mixed case
  for (const c of input) {
    const code = c.charCodeAt(0);
    if (code < 33 || code > 126) return { fault: "bad-characters" };
  }
  const sep = lower.lastIndexOf("1");
  if (sep < 1 || sep > 83 || lower.length - sep - 1 < 6) return { fault: "unknown-format" };
  const hrp = lower.slice(0, sep);
  const data: number[] = [];
  for (const c of lower.slice(sep + 1)) {
    const v = BECH32_INDEX[c];
    if (v === undefined || !Object.prototype.hasOwnProperty.call(BECH32_INDEX, c)) return { fault: "bad-characters" };
    data.push(v);
  }
  const pm = polymod([...hrpExpand(hrp), ...data]);
  const variant = pm === BECH32_CONST ? "bech32" : pm === BECH32M_CONST ? "bech32m" : null;
  if (!variant) return { fault: "bad-checksum" };
  return { hrp, data: data.slice(0, -6), variant };
}

/** 5-bit groups → bytes. An incomplete final group must be ≤ 4 bits and all zero (BIP 173, ZIP 173). */
function fromWords(words: readonly number[]): Uint8Array | null {
  let acc = 0;
  let bits = 0;
  const out: number[] = [];
  for (const w of words) {
    acc = ((acc << 5) | w) & 0xfff;
    bits += 5;
    while (bits >= 8) {
      bits -= 8;
      out.push((acc >> bits) & 0xff);
    }
  }
  if (bits >= 5 || ((acc << (8 - bits)) & 0xff) !== 0) return null;
  return Uint8Array.from(out);
}

// ---------------------------------------------------------------------------
// F4Jumble (ZIP 316)
// ---------------------------------------------------------------------------

const F4_HASH_LEN = 64; // ℓ_H: BLAKE2b-512's output in bytes
const F4_MIN = 38; // ZIP 316's current minimum; Revision 0 once said 48, and either is allowed for it
const F4_MAX = 4194368;
const ascii = (s: string) => Uint8Array.from([...s].map((c) => c.charCodeAt(0)));
const PERSONAL_H = ascii("UA_F4Jumble_H");
const PERSONAL_G = ascii("UA_F4Jumble_G");

function personal(prefix: Uint8Array, a: number, b: number, c: number): Uint8Array {
  const p = new Uint8Array(16);
  p.set(prefix);
  p[13] = a;
  p[14] = b;
  p[15] = c;
  return p;
}

/** H_i(u): BLAKE2b with output length ℓ_L and personalisation "UA_F4Jumble_H" ‖ [i, 0, 0]. */
function f4H(i: number, u: Uint8Array, outLen: number): Uint8Array {
  return blake2b(u, { dkLen: outLen, personalization: personal(PERSONAL_H, i, 0, 0) });
}

/** G_i(u): BLAKE2b-512 blocks with personalisation "UA_F4Jumble_G" ‖ [i] ‖ LE16(j), truncated to ℓ_R. */
function f4G(i: number, u: Uint8Array, outLen: number): Uint8Array {
  const out = new Uint8Array(outLen);
  const blocks = Math.ceil(outLen / F4_HASH_LEN);
  for (let j = 0; j < blocks; j++) {
    const h = blake2b(u, { dkLen: F4_HASH_LEN, personalization: personal(PERSONAL_G, i, j & 0xff, (j >> 8) & 0xff) });
    out.set(h.subarray(0, Math.min(F4_HASH_LEN, outLen - j * F4_HASH_LEN)), j * F4_HASH_LEN);
  }
  return out;
}

function xor(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length);
  for (let k = 0; k < a.length; k++) out[k] = a[k] ^ b[k];
  return out;
}

/** F4Jumble⁻¹ (ZIP 316). Exported for the test vectors; callers want `parseZcashAddress`. */
export function f4jumbleInv(m: Uint8Array): Uint8Array {
  if (m.length < F4_MIN || m.length > F4_MAX) throw new RangeError("F4Jumble message length out of range");
  const lL = Math.min(F4_HASH_LEN, Math.floor(m.length / 2));
  const lR = m.length - lL;
  const c = m.subarray(0, lL);
  const d = m.subarray(lL);
  const y = xor(c, f4H(1, d, lL));
  const x = xor(d, f4G(1, y, lR));
  const a = xor(y, f4H(0, x, lL));
  const b = xor(x, f4G(0, a, lR));
  const out = new Uint8Array(m.length);
  out.set(a);
  out.set(b, lL);
  return out;
}

/** F4Jumble (ZIP 316). Exported for the test vectors and for building addresses in tests. */
export function f4jumble(m: Uint8Array): Uint8Array {
  if (m.length < F4_MIN || m.length > F4_MAX) throw new RangeError("F4Jumble message length out of range");
  const lL = Math.min(F4_HASH_LEN, Math.floor(m.length / 2));
  const lR = m.length - lL;
  const a = m.subarray(0, lL);
  const b = m.subarray(lL);
  const x = xor(b, f4G(0, a, lR));
  const y = xor(a, f4H(0, x, lL));
  const d = xor(x, f4G(1, y, lR));
  const c = xor(y, f4H(1, d, lL));
  const out = new Uint8Array(m.length);
  out.set(c);
  out.set(d, lL);
  return out;
}

// ---------------------------------------------------------------------------
// Unified addresses (ZIP 316)
// ---------------------------------------------------------------------------

/** Required receiver lengths for the typecodes ZIP 316 defines. */
const UA_RECEIVER_LEN: Record<number, number> = {
  [UA_TYPECODE.p2pkh]: 20,
  [UA_TYPECODE.p2sh]: 20,
  [UA_TYPECODE.sapling]: 43,
  [UA_TYPECODE.orchard]: 43,
};

/** Typecodes and lengths above this are refused (ZIP 316). */
const UA_MAX_COMPACT = 0x2000000;
/** 0xC0–0xFC are metadata, never receivers; 0xE0–0xFC of those are MUST-understand (ZIP 316). */
const isMetadata = (t: number) => t >= 0xc0 && t <= 0xfc;
const isMustUnderstand = (t: number) => t >= 0xe0 && t <= 0xfc;
/** Revision 2's two MUST-understand items and their fixed lengths: expiry height (u32), expiry time (u64). */
const R2_KNOWN_MUST_UNDERSTAND: Record<number, number> = { 0xe0: 4, 0xe1: 8 };
const isTransparent = (t: number) => t === UA_TYPECODE.p2pkh || t === UA_TYPECODE.p2sh;

/** compactSize, canonical only, at most `UA_MAX_COMPACT` (ZIP 316; librustzcash `zcash_encoding`). */
function readCompactSize(buf: Uint8Array, at: number): { value: number; next: number } | null {
  if (at >= buf.length) return null;
  const first = buf[at];
  let value: number;
  let next: number;
  if (first < 0xfd) {
    value = first;
    next = at + 1;
  } else if (first === 0xfd) {
    if (at + 3 > buf.length) return null;
    value = buf[at + 1] | (buf[at + 2] << 8);
    if (value < 0xfd) return null;
    next = at + 3;
  } else if (first === 0xfe) {
    if (at + 5 > buf.length) return null;
    value = (buf[at + 1] | (buf[at + 2] << 8) | (buf[at + 3] << 16)) + buf[at + 4] * 0x1000000;
    if (value <= 0xffff) return null;
    next = at + 5;
  } else {
    return null; // 0xff: an eight-byte value is always above UA_MAX_COMPACT
  }
  return value > UA_MAX_COMPACT ? null : { value, next };
}

/**
 * Unified-address human-readable parts. Revision 0 (Active) is `u`; Revision 2 (Draft on 2026-11-22)
 * is `zu` (shielded-only) and `tu` (transparent-enabled). Revision 1's `ur` was withdrawn and is not
 * an address here. The regtest parts come from librustzcash, not the ZIP.
 */
const UA_HRPS: Record<string, { network: ZcashNetwork | "regtest"; revision: 0 | 2; prefix: "u" | "zu" | "tu" }> = {
  u: { network: "mainnet", revision: 0, prefix: "u" },
  utest: { network: "testnet", revision: 0, prefix: "u" },
  uregtest: { network: "regtest", revision: 0, prefix: "u" },
  zu: { network: "mainnet", revision: 2, prefix: "zu" },
  zutest: { network: "testnet", revision: 2, prefix: "zu" },
  zuregtest: { network: "regtest", revision: 2, prefix: "zu" },
  tu: { network: "mainnet", revision: 2, prefix: "tu" },
  tutest: { network: "testnet", revision: 2, prefix: "tu" },
  turegtest: { network: "regtest", revision: 2, prefix: "tu" },
};

function decodeUnified(hrp: string, words: number[]): ZcashAddress {
  const meta = UA_HRPS[hrp];
  const jumbled = fromWords(words);
  if (!jumbled) return { ok: false, fault: "bad-length" };
  if (jumbled.length < F4_MIN || jumbled.length > F4_MAX) return { ok: false, fault: "bad-length" };
  const plain = f4jumbleInv(jumbled);
  // The last 16 bytes are the human-readable part, zero-padded: proof the string was built for
  // this network, checked after un-jumbling so a string re-labelled for another network fails.
  const pad = plain.subarray(plain.length - 16);
  const hrpBytes = ascii(hrp);
  for (let k = 0; k < 16; k++) if (pad[k] !== (k < hrpBytes.length ? hrpBytes[k] : 0)) return { ok: false, fault: "bad-padding" };
  const body = plain.subarray(0, plain.length - 16);

  const items: number[] = [];
  let at = 0;
  while (at < body.length) {
    const tc = readCompactSize(body, at);
    if (!tc) return { ok: false, fault: "bad-receivers" };
    const len = readCompactSize(body, tc.next);
    if (!len) return { ok: false, fault: "bad-receivers" };
    if (len.next + len.value > body.length) return { ok: false, fault: "bad-receivers" }; // truncated item
    // Strictly ascending typecodes: no duplicates, no reordering.
    if (items.length > 0 && tc.value <= items[items.length - 1]) return { ok: false, fault: "bad-receivers" };
    const want = UA_RECEIVER_LEN[tc.value];
    if (want !== undefined && len.value !== want) return { ok: false, fault: "bad-receivers" };
    if (isMustUnderstand(tc.value)) {
      // Revision 0 may carry none. Revision 2 knows two, at fixed lengths; any other is "unsupported".
      if (meta.revision === 0) return { ok: false, fault: "bad-receivers" };
      const fixed = R2_KNOWN_MUST_UNDERSTAND[tc.value];
      if (fixed === undefined || len.value !== fixed) return { ok: false, fault: "bad-receivers" };
    }
    items.push(tc.value);
    at = len.next + len.value;
  }
  const data = items.filter((t) => !isMetadata(t));
  if (data.length === 0) return { ok: false, fault: "bad-receivers" };
  if (data.includes(UA_TYPECODE.p2pkh) && data.includes(UA_TYPECODE.p2sh)) return { ok: false, fault: "bad-receivers" };
  // Revision 0 must carry a shielded item. Like librustzcash, any non-transparent data item counts
  // (a typecode this build does not know may be a pool newer than it); ZIP 316 names 0x02 and 0x03.
  if (meta.revision === 0 && data.every(isTransparent)) return { ok: false, fault: "bad-receivers" };
  // Revision 2's `zu` promises shielded-only, so a transparent item in it is refused.
  if (meta.prefix === "zu" && data.some(isTransparent)) return { ok: false, fault: "bad-receivers" };
  if (meta.network === "regtest") return { ok: false, fault: "regtest" };
  return { ok: true, kind: "unified", network: meta.network, address: "", receivers: data, revision: meta.revision };
}

// ---------------------------------------------------------------------------
// The entry point
// ---------------------------------------------------------------------------

const SAPLING_HRPS: Record<string, ZcashNetwork | "regtest"> = { zs: "mainnet", ztestsapling: "testnet", zregtestsapling: "regtest" };
const TEX_HRPS: Record<string, ZcashNetwork | "regtest"> = { tex: "mainnet", textest: "testnet", texregtest: "regtest" };

function decodeBech32Kinds(s: string): ZcashAddress | null {
  const d = bech32Decode(s);
  if ("fault" in d) {
    // Only claim the string as a Bech32 address if its human-readable part is one of ours: otherwise
    // a Base58 string that happens to contain a '1' would be reported as a Bech32 fault.
    const sep = s.toLowerCase().lastIndexOf("1");
    const hrp = sep > 0 ? s.toLowerCase().slice(0, sep) : "";
    const ours = [UA_HRPS, SAPLING_HRPS, TEX_HRPS].some((t) => Object.prototype.hasOwnProperty.call(t, hrp));
    return ours ? { ok: false, fault: d.fault } : null;
  }
  const { hrp, data, variant } = d;
  const ours = [UA_HRPS, SAPLING_HRPS, TEX_HRPS].some((t) => Object.prototype.hasOwnProperty.call(t, hrp));
  if (!ours) return { ok: false, fault: "unknown-format" }; // a well-formed Bech32 string for something else (bc1…, cosmos1…)
  const words = [...data, ...bech32Checksum(hrp, data, variant)];
  const normalized = `${hrp}1${words.map((w) => BECH32_CHARSET[w]).join("")}`;
  if (Object.prototype.hasOwnProperty.call(UA_HRPS, hrp)) {
    if (variant !== "bech32m") return { ok: false, fault: "bad-checksum" };
    const r = decodeUnified(hrp, data);
    return r.ok ? { ...r, address: normalized } : r;
  }
  if (Object.prototype.hasOwnProperty.call(SAPLING_HRPS, hrp)) {
    if (variant !== "bech32") return { ok: false, fault: "bad-checksum" };
    const bytes = fromWords(data);
    if (!bytes || bytes.length !== 43) return { ok: false, fault: "bad-length" };
    const network = SAPLING_HRPS[hrp];
    if (network === "regtest") return { ok: false, fault: "regtest" };
    return { ok: true, kind: "sapling", network, address: normalized };
  }
  if (Object.prototype.hasOwnProperty.call(TEX_HRPS, hrp)) {
    if (variant !== "bech32m") return { ok: false, fault: "bad-checksum" };
    const bytes = fromWords(data);
    if (!bytes || bytes.length !== 20) return { ok: false, fault: "bad-length" };
    const network = TEX_HRPS[hrp];
    if (network === "regtest") return { ok: false, fault: "regtest" };
    return { ok: true, kind: "tex", network, address: normalized };
  }
  return null;
}

function bech32Checksum(hrp: string, data: readonly number[], variant: "bech32" | "bech32m"): number[] {
  const pm = polymod([...hrpExpand(hrp), ...data, 0, 0, 0, 0, 0, 0]) ^ (variant === "bech32" ? BECH32_CONST : BECH32M_CONST);
  return Array.from({ length: 6 }, (_, i) => (pm >>> (5 * (5 - i))) & 31);
}

/**
 * The longest string decoded. ZIP 316 lets a decoder that does not take its full 4 MiB support only
 * messages of at least 256 bytes (about 420 characters). 2,048 characters covers about 1,270 bytes,
 * well above every official vector (the longest is 509 characters). The full ceiling, about 6.7
 * million characters, cost 0.2–1.2 s per decode, and the exit screen decodes on every keystroke
 * (AUDIT-2026-11-23, ZX-5).
 */
export const ZCASH_ADDRESS_MAX_INPUT = 2048;

/**
 * Decode a Zcash address. Leading and trailing ASCII spaces, tabs and line breaks are ignored (a
 * copy-paste habit). Nothing else is: JavaScript's `trim()` would also strip a byte-order mark, a
 * no-break space and U+3000, which would let a string pass here that is not the string sent on
 * (AUDIT-2026-11-23, ZX-3). Callers should pass on `address`, never their input.
 */
export function parseZcashAddress(input: unknown): ZcashAddress {
  if (typeof input !== "string") return { ok: false, fault: "empty" };
  const s = input.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "");
  if (s.length === 0) return { ok: false, fault: "empty" };
  if (s.length > ZCASH_ADDRESS_MAX_INPUT) return { ok: false, fault: "bad-length" };
  const bech = decodeBech32Kinds(s);
  if (bech) return bech;
  // Not Base58 either. A string that starts like a transparent or Sprout address probably has a
  // character mistyped (0, O, I and l are not in Base58); anything else is simply not Zcash.
  if (!/^[1-9A-HJ-NP-Za-km-z]+$/.test(s)) return { ok: false, fault: /^(t[1-3m]|z[ct])/.test(s) && s.length <= 120 ? "bad-characters" : "unknown-format" };
  // Base58 strings for the kinds above are 35 (transparent) or 95 (Sprout) characters; a bound
  // keeps the BigInt decode cheap on a pasted essay.
  if (s.length > 120) return { ok: false, fault: "unknown-format" };
  return decodeBase58Check(s);
}
