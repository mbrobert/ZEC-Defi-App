/**
 * The in-app ZEC entry with its flag OFF, which is how it ships (docs/MASTER-PLAN.md D16, stage 1
 * item 3). Dark means absent: nothing renders and nothing leaves the browser.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fetchEntryReadiness, fetchEntryStatus, parseZecAmount, requestEntryQuote, zecEntryOffered } from "../lib/entry";

const ROOT = join(__dirname, "..");
const T1 = "t1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs";
const SOL = "13QkxhNMrTPxoCkRdYdJ65tFuwXPhL5gLS2Z5Nr6gjRK";

test("the entry is off in this build, and being off means no request leaves the browser at all", async () => {
  assert.equal(zecEntryOffered(), false);
  let called = 0;
  const spy = (async () => {
    called += 1;
    throw new Error("fetch must not be called while the entry is off");
  }) as unknown as typeof fetch;
  const r = await fetchEntryReadiness({ fetchImpl: spy });
  assert.deepEqual([r.ready, r.blockedBy], [false, "flag-off"]);
  const q = await requestEntryQuote({ zatoshiIn: "100000000", refundTo: T1, solanaRecipient: SOL, dry: true }, { fetchImpl: spy });
  assert.equal(q.kind, "refused");
  const s = await fetchEntryStatus({ depositAddress: T1, recipient: SOL, refundTo: T1, zatoshiIn: "100000000", minZecOut: "1000", requestDeadline: "2026-11-23T22:22:00.000Z" }, { fetchImpl: spy });
  assert.equal(s.kind, "unreadable");
  assert.equal(called, 0, "not the bridge, and not Oilskin's own service either");
});

test("the dark step renders nothing at all: the guard comes before any markup and any hook", () => {
  const src = readFileSync(join(ROOT, "components", "ZecBridgeIn.tsx"), "utf8");
  const guard = src.indexOf("if (!zecEntryOffered()) return null;");
  assert.ok(guard > 0, "the guard is gone");
  assert.ok(guard < src.indexOf("<section"), "the guard must come before any markup");
  assert.ok(guard < src.indexOf("useWallet()"), "and before the wallet is read");
});

test("the deposit address is rendered whole: no slice, no shortener, no ellipsis near it", () => {
  const src = readFileSync(join(ROOT, "components", "ZecBridgeIn.tsx"), "utf8");
  assert.doesNotMatch(src, /shortAddress|\.slice\(|substring\(|…\$\{|\.\.\.\$\{/, "something shortens a value on the bridge-in step");
  // And no CSS can cut it short on screen: the element wraps (break-all) and carries no clipping class.
  const el = /<p className="([^"]*)" data-testid="zec-in-deposit-address">\s*\{depositAddress\}/.exec(src);
  assert.ok(el, "the deposit address element");
  assert.match(el[1], /\bbreak-all\b/);
  assert.doesNotMatch(el[1], /truncate|line-clamp|overflow-hidden|whitespace-nowrap|text-ellipsis/);
});

test("the bridge is named in one place, and Oilskin's own service is sent no amount and no address", () => {
  const src = readFileSync(join(ROOT, "lib", "entry.ts"), "utf8");
  assert.equal(src.match(/https?:\/\/[a-z0-9.-]+/g)?.join(), "https://1click.chaindefuser.com");
  // The one request to the yield service is the readiness question, built with no parameters.
  assert.match(src, /new URL\("\/v1\/entry-readiness", ENV\.yieldUrl\)\.toString\(\), \{ signal: timeout\(\) \}/);
  assert.equal(src.split("ENV.yieldUrl").length - 1, 1, "the yield service is addressed exactly once");
  assert.doesNotMatch(src, /(fee|rate)[A-Za-z]*\s*[:=]\s*\d/i, "a number was typed for something nobody read");
});

test("a typed ZEC amount becomes zatoshi without a float", () => {
  const ok: [string, string][] = [["1", "100000000"], ["0.5", "50000000"], [".25", "25000000"], ["0.00132", "132000"], ["100", "10000000000"], ["1.", "100000000"], [" 2 ", "200000000"], ["0.00000001", "1"], ["123456789012.12345678", "12345678901212345678"]];
  for (const [text, z] of ok) assert.equal(parseZecAmount(text), z, text);
  for (const bad of ["", "0", "0.0", ".", "1e8", "-1", "1,5", "0.000000001", "1.2.3", "abc", "1 ZEC", "0x10", "1234567890123"]) assert.equal(parseZecAmount(bad), null, bad);
});
