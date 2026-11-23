/**
 * Zcash address decoding against the official vectors, and against every MUST-reject rule the
 * primary sources state (ZIP 173, ZIP 316, ZIP 320, the protocol spec §5.6).
 *
 * Fixtures in `test/fixtures/zcash/` are copied unmodified from zcash/zcash-test-vectors at commit
 * 78321beacb0e0477e33cd002b56585a107c2708c (2026-07-01), `test-vectors/json/`. The single strings
 * below are librustzcash's own unit-test strings (`components/zcash_address/src/encoding.rs` at
 * dc6e6a17, 2026-11-20, and `zcash_keys/src/encoding.rs`). Sources are recorded in
 * `docs/ZEC-ROUTES-PARTIAL-2026-11-22.md`, "Zcash address formats".
 *
 * The Bech32 encoder and the 8→5 conversion here are written independently of the module under
 * test, so a constructed address that decodes is evidence of two implementations agreeing, not of
 * one agreeing with itself.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { f4jumble, f4jumbleInv, parseZcashAddress, UA_TYPECODE, ZCASH_ADDRESS_MAX_INPUT } from "../dist/index.js";

const fixture = (name: string): unknown[] =>
  JSON.parse(readFileSync(fileURLToPath(new URL(`./fixtures/zcash/${name}`, import.meta.url)), "utf8")).slice(2);
const hex = (h: string) => Uint8Array.from(Buffer.from(h, "hex"));

// ---------------------------------------------------------------------------
// An independent Bech32/Bech32m encoder (BIP 173 / BIP 350 reference shape)
// ---------------------------------------------------------------------------

const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
function polymod(values: number[]): number {
  const G = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = (((chk & 0x1ffffff) << 5) ^ v) >>> 0;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk = (chk ^ G[i]) >>> 0;
  }
  return chk;
}
const expand = (hrp: string) => [...[...hrp].map((c) => c.charCodeAt(0) >> 5), 0, ...[...hrp].map((c) => c.charCodeAt(0) & 31)];
function encode(hrp: string, words: number[], variant: "bech32" | "bech32m"): string {
  const pm = polymod([...expand(hrp), ...words, 0, 0, 0, 0, 0, 0]) ^ (variant === "bech32" ? 1 : 0x2bc830a3);
  const check = Array.from({ length: 6 }, (_, i) => (pm >>> (5 * (5 - i))) & 31);
  return `${hrp}1${[...words, ...check].map((w) => CHARSET[w]).join("")}`;
}
function toWords(bytes: Uint8Array): number[] {
  const out: number[] = [];
  let acc = 0;
  let bits = 0;
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out.push((acc >> bits) & 31);
    }
    acc &= (1 << bits) - 1;
  }
  if (bits > 0) out.push((acc << (5 - bits)) & 31);
  return out;
}
function compact(n: number): number[] {
  if (n < 0xfd) return [n];
  if (n <= 0xffff) return [0xfd, n & 0xff, n >> 8];
  return [0xfe, n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff];
}
type Item = { tc: number; bytes: Uint8Array; rawTc?: number[]; rawLen?: number[] };
/** Build a unified address the way ZIP 316 says a producer does, with knobs to break each rule. */
function buildUa(hrp: string, items: Item[], opts: { padHrp?: string; trailing?: number[]; variant?: "bech32" | "bech32m" } = {}): string {
  const body: number[] = [];
  for (const it of items) body.push(...(it.rawTc ?? compact(it.tc)), ...(it.rawLen ?? compact(it.bytes.length)), ...it.bytes);
  body.push(...(opts.trailing ?? []));
  const pad = new Uint8Array(16);
  pad.set([...(opts.padHrp ?? hrp)].map((c) => c.charCodeAt(0)));
  const m = Uint8Array.from([...body, ...pad]);
  return encode(hrp, toWords(f4jumble(m)), opts.variant ?? "bech32m");
}
const bytes = (n: number, fill = 7) => new Uint8Array(n).fill(fill);
const SAPLING: Item = { tc: UA_TYPECODE.sapling, bytes: bytes(43) };
const ORCHARD: Item = { tc: UA_TYPECODE.orchard, bytes: bytes(43, 9) };
const P2PKH: Item = { tc: UA_TYPECODE.p2pkh, bytes: bytes(20, 1) };
const P2SH: Item = { tc: UA_TYPECODE.p2sh, bytes: bytes(20, 2) };

const fault = (s: string) => {
  const r = parseZcashAddress(s);
  return r.ok ? "ok" : r.fault;
};

// ---------------------------------------------------------------------------
// F4Jumble
// ---------------------------------------------------------------------------

test("F4Jumble matches all eight official vectors, both directions", () => {
  const rows = fixture("f4jumble.json") as [string, string][];
  assert.equal(rows.length, 8);
  for (const [normal, jumbled] of rows) {
    assert.equal(Buffer.from(f4jumble(hex(normal))).toString("hex"), jumbled, `length ${normal.length / 2}`);
    assert.equal(Buffer.from(f4jumbleInv(hex(jumbled))).toString("hex"), normal, `inverse, length ${normal.length / 2}`);
  }
  assert.throws(() => f4jumble(new Uint8Array(37)), RangeError, "below ZIP 316's 38-byte minimum");
  assert.throws(() => f4jumbleInv(new Uint8Array(37)), RangeError);
});

// ---------------------------------------------------------------------------
// The official encoded addresses
// ---------------------------------------------------------------------------

test("all 60 Revision 0 unified addresses decode, with the receivers the vector says they carry", () => {
  const rows = fixture("unified_address.json") as (string | number | null)[][];
  assert.equal(rows.length, 60);
  for (const [p2pkh, p2sh, sapling, orchard, unknownTc, , ua] of rows) {
    const want = [
      p2pkh !== null ? UA_TYPECODE.p2pkh : null,
      p2sh !== null ? UA_TYPECODE.p2sh : null,
      sapling !== null ? UA_TYPECODE.sapling : null,
      orchard !== null ? UA_TYPECODE.orchard : null,
      typeof unknownTc === "number" ? unknownTc : null,
    ].filter((t): t is number => t !== null);
    const r = parseZcashAddress(ua);
    assert.ok(r.ok, `${ua}: ${JSON.stringify(r)}`);
    assert.equal(r.kind, "unified");
    assert.equal(r.network, "mainnet");
    assert.equal(r.revision, 0);
    assert.deepEqual([...(r.receivers ?? [])], want, String(ua).slice(0, 30));
    assert.equal(r.address, ua);
  }
});

test("all 60 Revision 2 (Draft) unified addresses decode; expiry metadata is not a receiver", () => {
  const rows = fixture("unified_address_r2.json") as (string | number | null)[][];
  assert.equal(rows.length, 60);
  let zu = 0;
  let tu = 0;
  for (const [p2pkh, p2sh, sapling, orchard, , , ua] of rows) {
    const want = [
      p2pkh !== null ? UA_TYPECODE.p2pkh : null,
      p2sh !== null ? UA_TYPECODE.p2sh : null,
      sapling !== null ? UA_TYPECODE.sapling : null,
      orchard !== null ? UA_TYPECODE.orchard : null,
    ].filter((t): t is number => t !== null);
    const r = parseZcashAddress(ua);
    assert.ok(r.ok, `${ua}: ${JSON.stringify(r)}`);
    assert.equal(r.kind, "unified");
    assert.equal(r.revision, 2);
    assert.deepEqual([...(r.receivers ?? [])], want, String(ua).slice(0, 30));
    if (String(ua).startsWith("zu1")) zu++;
    if (String(ua).startsWith("tu1")) tu++;
  }
  assert.equal(zu + tu, 60, "every Revision 2 vector is zu or tu");
});

test("all 15 TEX vectors decode as TEX, and their t1 twins as P2PKH", () => {
  const rows = fixture("zip_0320.json") as [string, string, string][];
  assert.equal(rows.length, 15);
  for (const [t, , tex] of rows) {
    assert.deepEqual(parseZcashAddress(tex), { ok: true, kind: "tex", network: "mainnet", address: tex });
    assert.deepEqual(parseZcashAddress(t), { ok: true, kind: "p2pkh", network: "mainnet", address: t });
  }
});

test("librustzcash's transparent, Sapling, Sprout, TEX and unified strings, both networks", () => {
  const ok: [string, string, string][] = [
    ["t1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs", "p2pkh", "mainnet"],
    ["t3JZcvsuaXE6ygokL4XUiZSTrQBUoPYFnXJ", "p2sh", "mainnet"],
    ["tm9iMLAuYMzJ6jtFLcA7rzUmfreGuKvr7Ma", "p2pkh", "testnet"],
    ["t26YoyZ1iPgiMEWL4zGUm74eVWfhyDMXzY2", "p2sh", "testnet"],
    ["t1VmmGiyjVNeCjxDZzg7vZmd99WyzVby9yC", "p2pkh", "mainnet"],
    ["tex1s2rt77ggv6q989lr49rkgzmh5slsksa9khdgte", "tex", "mainnet"],
    ["tm9ofD7kHR7AF8MsJomEzLqGcrLCBkD9gDj", "p2pkh", "testnet"],
    ["textest1qyqszqgpqyqszqgpqyqszqgpqyqszqgpfcjgfy", "tex", "testnet"],
    ["zs1qqqqqqqqqqqqqqqqqqcguyvaw2vjk4sdyeg0lc970u659lvhqq7t0np6hlup5lusxle75c8v35z", "sapling", "mainnet"],
    ["ztestsapling1qqqqqqqqqqqqqqqqqqcguyvaw2vjk4sdyeg0lc970u659lvhqq7t0np6hlup5lusxle75ss7jnk", "sapling", "testnet"],
    ["zs1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqpq6d8g", "sapling", "mainnet"],
    ["zc8E5gYid86n4bo2Usdq1cpr7PpfoJGzttwBHEEgGhGkLUg7SPPVFNB2AkRFXZ7usfphup5426dt1buMmY3fkYeRrQGLa8y", "sprout", "mainnet"],
    ["ztJ1EWLKcGwF2S4NA17pAJVdco8Sdkz4AQPxt1cLTEfNuyNswJJc2BbBqYrsRZsp31xbVZwhF7c7a2L9jsF3p3ZwRWpqqyS", "sprout", "testnet"],
    ["u1qpatys4zruk99pg59gcscrt7y6akvl9vrhcfyhm9yxvxz7h87q6n8cgrzzpe9zru68uq39uhmlpp5uefxu0su5uqyqfe5zp3tycn0ecl", "unified", "mainnet"],
    ["utest10c5kutapazdnf8ztl3pu43nkfsjx89fy3uuff8tsmxm6s86j37pe7uz94z5jhkl49pqe8yz75rlsaygexk6jpaxwx0esjr8wm5ut7d5s", "unified", "testnet"],
  ];
  for (const [s, kind, network] of ok) {
    const r = parseZcashAddress(s);
    assert.ok(r.ok, `${s}: ${JSON.stringify(r)}`);
    assert.equal(r.kind, kind, s);
    assert.equal(r.network, network, s);
  }
  // Regtest decodes but is refused by name: it exists only on a developer's machine.
  assert.equal(fault("uregtest15xk7vj4grjkay6mnfl93dhsflc2yeunhxwdh38rul0rq3dfhzzxgm5szjuvtqdha4t4p2q02ks0jgzrhjkrav70z9xlvq0plpcjkd5z3"), "regtest");
  // librustzcash's NotZcash case: a Bech32m string under someone else's human-readable part.
  assert.equal(fault("uinvalid1ck5navqwcng43gvsxwrxsplc22p7uzlcag6qfa0zh09e87efq6rq8wsnv25umqjjravw70rl994n5ueuhza2fghge5gl7zrl2qp6cwmp"), "unknown-format");
});

// ---------------------------------------------------------------------------
// Typos — what this module is for
// ---------------------------------------------------------------------------

test("every single-character substitution in a t1 address is refused", () => {
  const good = "t1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs";
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let tried = 0;
  for (let i = 0; i < good.length; i++) {
    for (const c of alphabet) {
      if (c === good[i]) continue;
      const typo = good.slice(0, i) + c + good.slice(i + 1);
      const r = parseZcashAddress(typo);
      assert.equal(r.ok, false, `accepted ${typo}`);
      tried++;
    }
  }
  assert.ok(tried > 1900);
  // Characters Base58 leaves out on purpose (0, O, I, l) are named as such, not as "not Zcash".
  assert.equal(fault("t1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DL0s"), "bad-characters");
  assert.equal(fault("t1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLOs"), "bad-characters");
});

test("every single-character substitution in a unified, a Sapling and a TEX address is refused", () => {
  const samples = [
    "u1qpatys4zruk99pg59gcscrt7y6akvl9vrhcfyhm9yxvxz7h87q6n8cgrzzpe9zru68uq39uhmlpp5uefxu0su5uqyqfe5zp3tycn0ecl",
    "zs1qqqqqqqqqqqqqqqqqqcguyvaw2vjk4sdyeg0lc970u659lvhqq7t0np6hlup5lusxle75c8v35z",
    "tex1s2rt77ggv6q989lr49rkgzmh5slsksa9khdgte",
  ];
  for (const good of samples) {
    const sep = good.lastIndexOf("1");
    for (let i = sep + 1; i < good.length; i++) {
      for (const c of CHARSET) {
        if (c === good[i]) continue;
        const typo = good.slice(0, i) + c + good.slice(i + 1);
        assert.equal(parseZcashAddress(typo).ok, false, `accepted ${typo}`);
      }
    }
    // Two adjacent characters swapped: Bech32 catches it.
    const i = sep + 5;
    if (good[i] !== good[i + 1]) {
      const swapped = good.slice(0, i) + good[i + 1] + good[i] + good.slice(i + 2);
      assert.equal(fault(swapped), "bad-checksum", swapped);
    }
    // A dropped character.
    assert.equal(parseZcashAddress(good.slice(0, -8) + good.slice(-7)).ok, false);
  }
});

test("case: all-upper Bech32 is accepted and returned lower-cased; mixed case is refused", () => {
  const tex = "tex1s2rt77ggv6q989lr49rkgzmh5slsksa9khdgte";
  const up = parseZcashAddress(tex.toUpperCase());
  assert.ok(up.ok);
  assert.equal(up.address, tex);
  assert.equal(fault("tex1S2rt77ggv6q989lr49rkgzmh5slsksa9khdgte"), "bad-characters");
  // Base58 is case-sensitive: upper-casing a t-address is a different (and wrong) string.
  assert.equal(parseZcashAddress("T1HSC1LR8YKNBBE3TWRP88P6VFFC5T7DLBS").ok, false);
});

test("pasting habits: surrounding whitespace is ignored, anything inside is not", () => {
  assert.ok(parseZcashAddress("  t1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs\n").ok);
  assert.equal(parseZcashAddress("t1Hsc1LR8yKnbbe3tw Rp88p6vFfC5t7DLbs").ok, false);
  assert.equal(parseZcashAddress("zcash:t1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs").ok, false, "a URI is not an address");
  // ZX-3: only ASCII whitespace is ignored. JavaScript's trim() would also strip these, and the
  // string that passed would then not be the string sent on.
  for (const w of ["\uFEFF", "\u00A0", "\u3000", "\u2028", "\u200B", "\v", "\f"]) {
    assert.equal(parseZcashAddress(`${w}t1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs`).ok, false, JSON.stringify(w));
    assert.equal(parseZcashAddress(`t1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs${w}`).ok, false, JSON.stringify(w));
  }
  const pasted = parseZcashAddress("\r\n\t t1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs \n");
  assert.ok(pasted.ok);
  assert.equal(pasted.address, "t1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs", "the decoded address carries no whitespace");
});

// ---------------------------------------------------------------------------
// Checksum variant and network binding
// ---------------------------------------------------------------------------

test("each kind demands its own checksum variant: Bech32 for Sapling, Bech32m for unified and TEX", () => {
  const sapling = encode("zs", toWords(bytes(43)), "bech32");
  assert.equal(fault(sapling), "ok");
  assert.equal(fault(encode("zs", toWords(bytes(43)), "bech32m")), "bad-checksum");
  assert.equal(fault(encode("tex", toWords(bytes(20)), "bech32m")), "ok");
  assert.equal(fault(encode("tex", toWords(bytes(20)), "bech32")), "bad-checksum", "ZIP 320: a Bech32-only checksum MUST be rejected");
  assert.equal(fault(buildUa("u", [SAPLING])), "ok");
  assert.equal(fault(buildUa("u", [SAPLING], { variant: "bech32" })), "bad-checksum");
});

test("a unified address relabelled for another network fails on its padding, not just its checksum", () => {
  // Built for testnet (padding "utest"), labelled and checksummed as mainnet "u": the Bech32m
  // checksum is fine, so only the F4Jumble padding can catch it — which is why ZIP 316 has it.
  assert.equal(fault(buildUa("u", [SAPLING], { padHrp: "utest" })), "bad-padding");
  assert.equal(fault(buildUa("utest", [SAPLING], { padHrp: "u" })), "bad-padding");
  assert.equal(fault(buildUa("utest", [SAPLING])), "ok");
});

test("exact lengths: Sapling 43 bytes, TEX 20, transparent 20 behind a known prefix", () => {
  assert.equal(fault(encode("zs", toWords(bytes(42)), "bech32")), "bad-length");
  assert.equal(fault(encode("zs", toWords(bytes(44)), "bech32")), "bad-length");
  assert.equal(fault(encode("tex", toWords(bytes(21)), "bech32m")), "bad-length");
  // Non-zero padding bits in the last 5-bit group (BIP 173, ZIP 173): 43 bytes = 344 bits leave 1
  // padding bit; set it.
  const words = toWords(bytes(43));
  words[words.length - 1] |= 1;
  assert.equal(fault(encode("zs", words, "bech32")), "bad-length");
});

// ---------------------------------------------------------------------------
// ZIP 316's MUST-reject rules, one by one
// ---------------------------------------------------------------------------

test("ZIP 316: receivers must be strictly ascending, never repeated, and of their typecode's length", () => {
  assert.equal(fault(buildUa("u", [P2PKH, SAPLING, ORCHARD])), "ok");
  assert.equal(fault(buildUa("u", [ORCHARD, SAPLING])), "bad-receivers", "out of order");
  assert.equal(fault(buildUa("u", [SAPLING, SAPLING])), "bad-receivers", "duplicate");
  assert.equal(fault(buildUa("u", [{ tc: UA_TYPECODE.sapling, bytes: bytes(42) }])), "bad-receivers", "Sapling of 42 bytes");
  assert.equal(fault(buildUa("u", [{ tc: UA_TYPECODE.p2pkh, bytes: bytes(21) }, SAPLING])), "bad-receivers", "P2PKH of 21 bytes");
});

test("ZIP 316: never both transparent kinds; Revision 0 needs a shielded receiver; zu may not carry transparent", () => {
  assert.equal(fault(buildUa("u", [P2PKH, P2SH, SAPLING])), "bad-receivers");
  assert.equal(fault(buildUa("u", [P2PKH])), "bad-receivers", "a transparent-only Revision 0 address");
  assert.equal(fault(buildUa("u", [P2SH])), "bad-receivers");
  assert.equal(fault(buildUa("tu", [P2PKH])), "ok", "Revision 2's tu may be transparent-only");
  assert.equal(fault(buildUa("zu", [P2PKH, ORCHARD])), "bad-receivers", "zu promises shielded-only");
  assert.equal(fault(buildUa("zu", [ORCHARD])), "ok");
  // An unknown typecode is ignored, not refused, and (like librustzcash) counts as non-transparent.
  const unknown = parseZcashAddress(buildUa("u", [SAPLING, { tc: 0xfffa, bytes: bytes(5) }]));
  assert.ok(unknown.ok);
  assert.deepEqual([...(unknown.receivers ?? [])], [UA_TYPECODE.sapling, 0xfffa]);
});

test("ZIP 316: metadata — none alone, MUST-understand refused in Revision 0, known expiry items sized in Revision 2", () => {
  // 30 bytes keeps the message above F4Jumble's 38-byte floor, so only the "no receiver" rule can refuse it.
  assert.equal(fault(buildUa("u", [{ tc: 0xc0, bytes: bytes(30) }])), "bad-receivers", "metadata only");
  const withC0 = parseZcashAddress(buildUa("u", [SAPLING, { tc: 0xc0, bytes: bytes(4) }]));
  assert.ok(withC0.ok, "0xC0 in an address is ignored");
  assert.deepEqual([...(withC0.receivers ?? [])], [UA_TYPECODE.sapling], "metadata is not a receiver");
  assert.equal(fault(buildUa("u", [SAPLING, { tc: 0xe0, bytes: bytes(4) }])), "bad-receivers", "Revision 0 with expiry height");
  assert.equal(fault(buildUa("zu", [ORCHARD, { tc: 0xe0, bytes: bytes(4) }])), "ok");
  assert.equal(fault(buildUa("zu", [ORCHARD, { tc: 0xe1, bytes: bytes(8) }])), "ok");
  assert.equal(fault(buildUa("zu", [ORCHARD, { tc: 0xe0, bytes: bytes(5) }])), "bad-receivers", "expiry height is a u32");
  assert.equal(fault(buildUa("zu", [ORCHARD, { tc: 0xe2, bytes: bytes(4) }])), "bad-receivers", "an unknown MUST-understand item");
});

test("ZIP 316: framing — truncated items, trailing bytes, non-canonical and oversized compactSize", () => {
  assert.equal(fault(buildUa("u", [SAPLING], { trailing: [0x03] })), "bad-receivers", "a typecode with no length");
  assert.equal(fault(buildUa("u", [SAPLING], { trailing: [0x03, 43, 1, 2] })), "bad-receivers", "an item shorter than its length");
  assert.equal(fault(buildUa("u", [{ ...SAPLING, rawTc: [0xfd, 0x02, 0x00] }])), "bad-receivers", "typecode 2 in three bytes");
  assert.equal(fault(buildUa("u", [{ ...SAPLING, rawLen: [0xfd, 43, 0x00] }])), "bad-receivers", "length 43 in three bytes");
  assert.equal(fault(buildUa("u", [SAPLING, { tc: 0x2000001, bytes: bytes(1) }])), "bad-receivers", "typecode above 0x2000000");
  assert.equal(fault(buildUa("u", [SAPLING, { tc: 0xfffa, bytes: new Uint8Array(0), rawTc: [0xff, 0xfa, 0xff, 0, 0, 0, 0, 0, 0] }])), "bad-receivers", "an eight-byte compactSize");
});

// ---------------------------------------------------------------------------
// Things that are not Zcash addresses at all
// ---------------------------------------------------------------------------

test("not a Zcash address: other chains, viewing keys, junk, and non-strings", () => {
  for (const s of [
    "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed",
    "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq",
    "So11111111111111111111111111111111111111112",
    "1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2",
    "hello",
  ]) {
    const r = parseZcashAddress(s);
    assert.equal(r.ok, false, s);
  }
  assert.equal(fault("bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq"), "unknown-format");
  // A unified viewing key's human-readable part is not an address's.
  assert.equal(fault(encode("uview", toWords(bytes(60)), "bech32m")), "unknown-format");
  for (const v of [undefined, null, 42, {}, [], "", "   "]) assert.deepEqual(parseZcashAddress(v), { ok: false, fault: "empty" });
  // ZX-5: a long paste is refused before any decoding, at ZCASH_ADDRESS_MAX_INPUT characters.
  assert.equal(ZCASH_ADDRESS_MAX_INPUT, 2048);
  const t0 = performance.now();
  assert.equal(fault("u1" + "q".repeat(7_000_000)), "bad-length");
  assert.equal(fault("u1" + "q".repeat(ZCASH_ADDRESS_MAX_INPUT - 1)), "bad-length");
  assert.ok(performance.now() - t0 < 200, "refused without decoding");
  // Every official vector is far inside the cap.
  const longest = Math.max(...(fixture("unified_address.json") as string[][]).map((r) => r[6].length));
  assert.ok(longest < ZCASH_ADDRESS_MAX_INPUT / 3, `longest official UA is ${longest}`);
});
