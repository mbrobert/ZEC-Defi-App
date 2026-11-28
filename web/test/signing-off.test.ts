/**
 * Next up 15: when signing is off, say why in plain words. `useDeployment` returns `configured` and `error` (a pin
 * mismatch, a non-canonical Permit2, an unreadable router); SignStep used to give one sentence for every case.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { BANNED_WORDS } from "../lib/copy";
import { signingOffReason } from "../lib/signingOff";

const ROUTER = "0x1111111111111111111111111111111111111111";

test("not configured: the site has no contracts named, nothing to check", () => {
  const r = signingOffReason({ configured: false, error: null, loading: false });
  assert.equal(r.kind, "not-configured");
  assert.match(r.sentence, /has no Oilskin contracts configured yet/);
  assert.equal(r.detail, null);
});

test("a pin mismatch: the chain named a different contract than the one on record — refused, never signed", () => {
  const r = signingOffReason({ configured: true, error: `router REGISTRY 0x2222222222222222222222222222222222222222 is not the pinned 0x3333333333333333333333333333333333333333 — refusing`, loading: false });
  assert.equal(r.kind, "pin-mismatch");
  assert.match(r.sentence, /does not match the address this site has on record/);
  assert.match(r.sentence, /nothing is signed/);
  assert.match(r.detail!, /REGISTRY/);
  for (const e of [`router LP_VENUE_DIRECT 0x2222222222222222222222222222222222222222 but the deployment is pinned none — refusing`, `no pinned deployment record for router ${ROUTER} — refusing`]) {
    assert.equal(signingOffReason({ configured: true, error: e, loading: false }).kind, "pin-mismatch", e);
  }
});

test("a router whose Permit2 is not the canonical one is named as such", () => {
  const r = signingOffReason({ configured: true, error: `router Permit2 0x4444444444444444444444444444444444444444 is not the canonical Permit2 — refusing`, loading: false });
  assert.equal(r.kind, "wrong-permit2");
  assert.match(r.sentence, /approval contract.*is not the standard one/);
});

test("an unreadable chain is a retry, not a refusal", () => {
  for (const e of ["router views unreadable", "registry entry floor unreadable — the slider has no minimum without it", "HTTP request failed. Status: 429"]) {
    const r = signingOffReason({ configured: true, error: e, loading: false });
    assert.equal(r.kind, "unreadable", e);
    assert.match(r.sentence, /could not read .* Reload the page to try again/);
    assert.equal(r.detail, e);
  }
});

test("still checking: says so, and nothing else", () => {
  const r = signingOffReason({ configured: true, error: null, loading: true });
  assert.equal(r.kind, "checking");
  assert.match(r.sentence, /Checking the contracts this site uses/);
});

test("every sentence is plain and honest: no banned word, no address", () => {
  const cases = [
    { configured: false, error: null, loading: false },
    { configured: true, error: null, loading: true },
    { configured: true, error: "router REGISTRY 0x2 is not the pinned 0x3 — refusing", loading: false },
    { configured: true, error: "router Permit2 0x4 is not the canonical Permit2 — refusing", loading: false },
    { configured: true, error: "router views unreadable", loading: false },
  ];
  for (const c of cases) {
    const { sentence } = signingOffReason(c);
    for (const w of BANNED_WORDS) assert.ok(!sentence.toLowerCase().includes(w), `${w} in: ${sentence}`);
    assert.ok(!/0x[0-9a-fA-F]/.test(sentence), `no address in the plain sentence: ${sentence}`);
  }
});
