/**
 * RT-20261124-2 — the bridge-in forgets the bridge's "Do not send ZEC to it" (commit 1dea906).
 *
 * After a deposit address is issued, ZecBridgeIn polls the bridge's status. A 404 ("no record of this
 * deposit address") or a mismatching record sets `disowned`, which replaces the send prompt with a
 * warning. But `disowned` is derived from the LATEST read only, and polling continues. The next read
 * that times out or gets a 5xx is "unreadable", so `disowned` goes false. With no good read seen,
 * `sendPrompt` is true again: "send exactly X ZEC to:" and the Copy button come back for an address
 * the bridge has just disowned.
 *
 * The decision is inline in the component and no web test renders React, so this pins the source:
 * a disowning read must be latched in its own state (cleared only by discard()), not re-derived
 * from whatever the last poll returned. Passing = the warning sticks.
 * No network, no env: one read of this repo's own source file.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = readFileSync(join(__dirname, "..", "components", "ZecBridgeIn.tsx"), "utf8");

test("RT-20261124-2: `disowned` is not re-derived from the latest poll alone (an unreadable read after a 404 must not bring back the send prompt)", () => {
  assert.doesNotMatch(
    SRC,
    /const disowned\s*=\s*status\?\.kind === "not-found" \|\| status\?\.kind === "mismatch"\s*;/,
    "disowned follows only the latest status read: [404, timeout] shows the send prompt again",
  );
});

test("RT-20261124-2: a disowning read is latched in state that only discard() clears", () => {
  assert.match(SRC, /\bset\w*Disown\w*\(/, "no state records that the bridge disowned the address");
  const discard = SRC.slice(SRC.indexOf("const discard"), SRC.indexOf("};", SRC.indexOf("const discard")));
  assert.match(discard, /set\w*Disown\w*\(/, "discard() must be what clears the latched warning");
});
