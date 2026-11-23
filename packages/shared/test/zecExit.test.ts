import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  ZEC_EXIT_FACTS_DOC,
  ZEC_EXIT_FACTS_READY_LINE,
  ZEC_EXIT_OPEN_QUESTIONS,
  ZEC_EXIT_TRANSPARENT_ONLY,
  checkZecExitDestination,
  zecExitFactsDeclareReady,
  zecExitReadiness,
  zecExitRefusal,
} from "../dist/index.js";

test("the door is shut, and a missing facts file beats an enabled flag", () => {
  // Precedence is the whole point. A flag is a decision somebody made; the facts file is a
  // precondition, and CLAUDE.md rule 3 does not let a decision override it.
  const noFacts = zecExitReadiness({ factsPresent: false, flagEnabled: true });
  assert.equal(noFacts.ready, false);
  assert.equal(noFacts.blockedBy, "facts-missing");
  assert.match(noFacts.reason, /does not offer a route it has not read/i);
  assert.ok(noFacts.reason.includes(ZEC_EXIT_FACTS_DOC), "the refusal names the document that would unblock it");

  const flagOff = zecExitReadiness({ factsPresent: true, flagEnabled: false });
  assert.equal(flagOff.ready, false);
  assert.equal(flagOff.blockedBy, "flag-off");

  const open = zecExitReadiness({ factsPresent: true, flagEnabled: true });
  assert.deepEqual(open, { ready: true, blockedBy: null, reason: "" });
});

test("a refusal is never blank, and cannot be built for an open door", () => {
  for (const input of [
    { factsPresent: false, flagEnabled: false },
    { factsPresent: false, flagEnabled: true },
    { factsPresent: true, flagEnabled: false },
  ]) {
    const r = zecExitRefusal(zecExitReadiness(input));
    assert.equal(r.error, "zec_exit_unavailable");
    assert.ok(r.reason.trim().length > 40, JSON.stringify(input));
  }
  assert.throws(() => zecExitRefusal(zecExitReadiness({ factsPresent: true, flagEnabled: true })));
});

test("this module cannot reach the network: it holds no endpoint, no rate and no fee", () => {
  // The rule from ZEC-FORMS-AND-DOORS-2026-09-15.md §3.1 — the service proxies a LIVE quote and
  // "never caches a rate into code" — and there is no live quote to proxy until Step Z1 has read
  // what the endpoint returns. Pinning it by reading the source is the only way this stays true
  // when somebody wires the real thing up in a hurry.
  const src = readFileSync(fileURLToPath(new URL("../src/zecExit.ts", import.meta.url)), "utf8");
  assert.doesNotMatch(src, /https?:\/\//, "a URL appeared in the dark module");
  assert.doesNotMatch(src, /\bfetch\s*\(/, "a fetch appeared in the dark module");
  // No numeric rate, fee or basis-point constant. Decimal places named in prose are fine; an
  // assignment of a number to something that sounds like a price is not.
  assert.doesNotMatch(src, /(fee|rate|slippage|bps|minimum|maximum)[A-Za-z]*\s*[:=]\s*\d/i, "a number was typed for something nobody read");
});

test("the exit sends only to a mainnet t1 or t3 address whose checksum is right", () => {
  // NEAR Intents' documentation: Zcash "Transparent addresses only" (ZEC-ROUTES-PARTIAL-2026-11-22.md §2).
  for (const t of ["t1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs", "t3JZcvsuaXE6ygokL4XUiZSTrQBUoPYFnXJ", "  t1VmmGiyjVNeCjxDZzg7vZmd99WyzVby9yC "]) {
    const d = checkZecExitDestination(t);
    assert.equal(d.accepted, true, t);
    assert.equal(d.label, "Transparent");
    assert.match(d.sentence, /Anyone can see what lands there/);
    assert.match(d.sentence, /matches the address your own wallet shows/, "a right checksum is not the right owner");
    assert.equal(d.address, t.trim(), "what is sent on is the decoded address, not the paste");
  }
  const refused: [string, RegExp][] = [
    // A t1 with one character changed: the case this module exists for.
    ["t1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbt", /checksum does not match/],
    ["tm9iMLAuYMzJ6jtFLcA7rzUmfreGuKvr7Ma", /testnet/i],
    ["zs1qqqqqqqqqqqqqqqqqqcguyvaw2vjk4sdyeg0lc970u659lvhqq7t0np6hlup5lusxle75c8v35z", /Sapling shielded address.*t1 or t3/],
    ["u1qpatys4zruk99pg59gcscrt7y6akvl9vrhcfyhm9yxvxz7h87q6n8cgrzzpe9zru68uq39uhmlpp5uefxu0su5uqyqfe5zp3tycn0ecl", /unified address with no transparent part/],
    ["tex1s2rt77ggv6q989lr49rkgzmh5slsksa9khdgte", /TEX address.*does not rewrite/],
    ["zc8E5gYid86n4bo2Usdq1cpr7PpfoJGzttwBHEEgGhGkLUg7SPPVFNB2AkRFXZ7usfphup5426dt1buMmY3fkYeRrQGLa8y", /Sprout/],
    ["0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", /does not recognise/],
    ["", /Paste the Zcash address/],
  ];
  for (const [s, re] of refused) {
    const d = checkZecExitDestination(s);
    assert.equal(d.accepted, false, s);
    if (d.kind === null) assert.equal(d.address, null, s);
    assert.match(d.sentence, re, s);
  }
  // A unified address that carries a transparent receiver is still refused: ZIP 316 lets a
  // transparent-only sender use that receiver, but turning a UA into a t-address on the user's
  // behalf is a product decision nobody has made, and it would make public a payment they meant to
  // keep in the shielded pool.
  // The first official Revision 0 vector carries a P2PKH and a Sapling receiver.
  const vectors = JSON.parse(readFileSync(fileURLToPath(new URL("./fixtures/zcash/unified_address.json", import.meta.url)), "utf8")).slice(2);
  const withT: string = vectors.find((row: (string | null)[]) => row[0] !== null && row[1] === null)[6];
  const u = checkZecExitDestination(withT);
  assert.equal(u.kind, "unified");
  assert.equal(u.accepted, false);
  assert.match(u.sentence, /includes a transparent part/);
  // Every sentence is plain about the one fact the route imposes.
  assert.match(ZEC_EXIT_TRANSPARENT_ONLY, /only to a transparent Zcash address/);
  assert.match(ZEC_EXIT_TRANSPARENT_ONLY, /can be seen by anyone/);
});

test("Step Z1's checklist names what is still unread", () => {
  assert.ok(ZEC_EXIT_OPEN_QUESTIONS.length >= 8);
  const all = ZEC_EXIT_OPEN_QUESTIONS.join(" ");
  // The address formats were read on 2026-11-22 and are decoded now, so they left the list.
  assert.doesNotMatch(all, /ZIP 316/);
  for (const need of [/signer set/, /withdrawal delay/i, /no solver fills|nobody fills|no solver/i, /asks who you are/i]) {
    assert.match(all, need, String(need));
  }
});

test("a facts file opens the first lock only by carrying the readiness line alone on a line", () => {
  // The lock once opened on the file NAME, so a partial pass filed as VERIFIED-ZEC-ROUTES-<date>.md
  // (endpoints read, no live quote measured) would have left only the operator's flag. The line is
  // the author's statement that every Step Z1 question is answered.
  assert.equal(zecExitFactsDeclareReady(`# Step Z1\n\n${ZEC_EXIT_FACTS_READY_LINE}\n`), true);
  assert.equal(zecExitFactsDeclareReady(`# Step Z1\r\n${ZEC_EXIT_FACTS_READY_LINE}   \r\n`), true, "trailing whitespace and CRLF tolerated");
  // ZX-4: every way a document QUOTES the line, rather than states it, stays shut.
  const L = ZEC_EXIT_FACTS_READY_LINE;
  assert.equal(zecExitFactsDeclareReady(`Add this line when done:\n\n    ${L}\n`), false, "an indented code block");
  assert.equal(zecExitFactsDeclareReady(`   ${L}`), false, "any leading whitespace");
  assert.equal(zecExitFactsDeclareReady(`Template:\n\`\`\`\n${L}\n\`\`\`\n`), false, "a fenced block");
  assert.equal(zecExitFactsDeclareReady(`~~~md\n${L}\n~~~\n`), false, "a tilde fence");
  assert.equal(zecExitFactsDeclareReady(`\`\`\`\`\n\`\`\`\n${L}\n\`\`\`\`\n`), false, "a shorter fence inside a longer one does not close it");
  assert.equal(zecExitFactsDeclareReady(`<!--\n${L}\n-->\n`), false, "an HTML comment");
  assert.equal(zecExitFactsDeclareReady(`<!-- ${L} -->`), false, "a one-line HTML comment");
  // ...and the real line still counts after a fence or a comment has closed.
  assert.equal(zecExitFactsDeclareReady(`\`\`\`\nexample\n\`\`\`\n<!-- note -->\n${L}\n`), true);
  assert.equal(zecExitFactsDeclareReady("# Step Z1\nThe quote endpoint returned 500.\n"), false);
  assert.equal(zecExitFactsDeclareReady(`Not yet: \`${ZEC_EXIT_FACTS_READY_LINE}\``), false, "quoted inside a sentence");
  assert.equal(zecExitFactsDeclareReady(`> ${ZEC_EXIT_FACTS_READY_LINE}`), false, "quoted as a block quote");
  assert.equal(zecExitFactsDeclareReady(ZEC_EXIT_FACTS_READY_LINE.toLowerCase()), false, "exact, not case-folded");
  for (const v of [undefined, null, 42, {}, ""]) assert.equal(zecExitFactsDeclareReady(v), false);
  // The refusal tells a reader what would open it.
  assert.match(zecExitReadiness({ factsPresent: false, flagEnabled: true }).reason, /every question in it is answered/);
});
