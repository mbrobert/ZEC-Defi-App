/**
 * RT-20261128-12 (Low, honest copy — CLAUDE.md rule 9) — the pin-mismatch sentence claims "Nothing has moved".
 *
 * `signingOffReason` (web/lib/signingOff.ts) shows its pin-mismatch sentence on /new and the dashboard exactly when
 * the page has stopped trusting the chain's answers (a lying RPC (remote procedure call) endpoint, or a mis-set
 * pin). At that moment the page cannot know that nothing moved: it has no trusted read of the user's funds, and a
 * mis-pointed contract may already have been signed against elsewhere. The sentence must not assert it.
 *
 * What this proves: for the pin-mismatch refusal, the sentence does not claim "nothing has moved". Control: every
 * other kind still renders its sentence, and the pin-mismatch kind and detail are unchanged.
 *
 * Passing = the attack fails (no unfounded reassurance). Fails on today's code: the sentence says "Nothing has moved".
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { signingOffReason } from "../lib/signingOff";

const MISMATCH = "router REGISTRY 0xa77ac4e5a77ac4e5a77ac4e5a77ac4e5a77ac4e5 is not the pinned 0x5555555555555555555555555555555555555555 — refusing";

test("control: the pin-mismatch refusal is still classed as one, with its raw detail", () => {
  const r = signingOffReason({ configured: true, loading: false, error: MISMATCH });
  assert.equal(r.kind, "pin-mismatch");
  assert.equal(r.detail, MISMATCH);
  assert.match(r.sentence, /Signing is off/);
});

test("control: the other reasons render a sentence", () => {
  const cases: [Parameters<typeof signingOffReason>[0], string][] = [
    [{ configured: false, loading: false, error: null }, "not-configured"],
    [{ configured: true, loading: true, error: null }, "checking"],
    [{ configured: true, loading: false, error: "router PERMIT2 0xa77a is not the canonical Permit2" }, "wrong-permit2"],
    [{ configured: true, loading: false, error: "fetch failed" }, "unreadable"],
  ];
  for (const [input, kind] of cases) {
    const r = signingOffReason(input);
    assert.equal(r.kind, kind);
    assert.ok(r.sentence.length > 20, r.sentence);
  }
});

test("RT-20261128-12: the pin-mismatch sentence does not claim nothing has moved", () => {
  for (const error of [MISMATCH, "no pinned deployment record for chain 8453", "router REGISTRY pinned none"]) {
    const r = signingOffReason({ configured: true, loading: false, error });
    assert.equal(r.kind, "pin-mismatch", error);
    assert.doesNotMatch(r.sentence, /nothing has moved/i, `the page has stopped trusting the chain, so it cannot know: ${r.sentence}`);
  }
});
