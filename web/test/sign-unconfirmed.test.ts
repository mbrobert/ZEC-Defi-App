/**
 * Next up 46 (RT-20261126-7): SignStep's wiring after an open that was sent but whose result could not be read. No web
 * test renders React, so the component is pinned by its source: the panel replaces the Start / "Try again" button,
 * "Check again" only re-reads the receipt (never `run`), and the flow is not marked complete until it does.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { bannedWordsIn } from "../lib/copy";

const SRC = readFileSync(join(__dirname, "..", "components", "wizard", "SignStep.tsx"), "utf8");
const NEW = readFileSync(join(__dirname, "..", "app", "new", "page.tsx"), "utf8");

test("the unconfirmed panel takes the place of the Start / Try again button", () => {
  assert.match(SRC, /\{unconfirmed && !finished \? \(/);
  assert.match(SRC, /data-testid="sign-unconfirmed"/);
});

test("Check again re-reads the receipt and never runs the flow again", () => {
  const body = SRC.slice(SRC.indexOf("async function checkAgain"), SRC.indexOf("async function start"));
  assert.match(body, /checkReceipt\(unconfirmed\.hash\)/);
  assert.doesNotMatch(body, /\brun\(/, "no signing path from the recovery");
});

test("an unconfirmed open is not completed: no account, no clearInflight, no onDone until the receipt reads", () => {
  const branch = SRC.slice(SRC.indexOf("if (res?.unconfirmed) {"), SRC.indexOf("} else if (res) {"));
  assert.doesNotMatch(branch, /setAccount|clearInflight|onDone/);
});

test("/new passes a single receipt read (not a 180 s wait) as Check again", () => {
  assert.match(NEW, /checkReceipt=\{publicClient \? async \(hash\) => \(\{ status: \(await publicClient\.getTransactionReceipt\(\{ hash \}\)\)\.status \}\)/);
});

test("the panel's words use no banned word", () => {
  const panel = SRC.slice(SRC.indexOf('data-testid="sign-unconfirmed"'), SRC.indexOf('data-testid="sign-check-again"'));
  assert.deepEqual(bannedWordsIn(panel), []);
});


test("review: the done card's keeper note follows the open's own answer, never always", () => {
  assert.match(SRC, /setGrantNotAsked\(unconfirmed\.grantLeft\)/);
  assert.doesNotMatch(SRC, /setGrantNotAsked\(true\)/);
});

test("review: a reverted re-read says one thing, clears the in-flight record, and starts again only on a fresh page", () => {
  const body = SRC.slice(SRC.indexOf("async function checkAgain"), SRC.indexOf("async function start"));
  const reverted = body.slice(body.indexOf("} else {"));
  assert.match(reverted, /setOpenReverted\(true\)/);
  assert.match(reverted, /clearInflight\(\)/);
  assert.match(SRC, /openReverted \? "The open did not happen/);
  assert.match(SRC, /href="\/new" data-testid="sign-start-fresh"/);
});


test("review of Next up 45: the dashboard never shows 'No positions yet.' for an account read that failed", () => {
  const DASH = readFileSync(join(__dirname, "..", "app", "dashboard", "page.tsx"), "utf8");
  assert.match(DASH, /const unread = s\.mode === "live" && !loading && !account && accountUnread;/);
  assert.match(DASH, /const empty = s\.mode === "live" && !loading && !unread &&/);
  assert.ok(DASH.indexOf("{unread ? (") < DASH.indexOf(") : empty ? ("), "the unread branch comes first");
});
