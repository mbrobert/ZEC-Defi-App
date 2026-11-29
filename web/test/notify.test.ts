import { test } from "node:test";
import assert from "node:assert/strict";
import { HF_LADDER, ladderFor } from "@zyo/shared";
import { alertRungFor, bannerStateFor, shouldNotify } from "../lib/notify";

test("alertRungFor: healthy / no-debt / unreadable HF all mean no alert", () => {
  assert.equal(alertRungFor(2.0), null);
  assert.equal(alertRungFor(1.12), null); // warn fires strictly below 1.12 on the 1.13 floor's ladder
  assert.equal(alertRungFor(1.23, ladderFor(1.25)), null); // and strictly below 1.23 on a 1.25 entry's ladder
  assert.equal(alertRungFor(Number.POSITIVE_INFINITY), null); // Aave's no-debt sentinel
  assert.equal(alertRungFor(Number.NaN), null); // dashboard mid-load — never throw
  assert.equal(alertRungFor(-1), null);
  assert.equal(alertRungFor(null), null);
  assert.equal(alertRungFor(undefined), null);
});

test("alertRungFor: returns the same rung the keeper's ladder would fire, most severe crossed", () => {
  // The 1.13 floor's ladder (the default): warn 1.12 / repay 1.09 / derisk 1.07 / emergency 1.05.
  assert.equal(alertRungFor(1.1)?.id, "warn");
  assert.equal(alertRungFor(1.08)?.id, "repay");
  assert.equal(alertRungFor(1.06)?.id, "derisk");
  assert.equal(alertRungFor(1.04)?.id, "emergency");
  // A 1.25 entry's ladder: warn 1.23 / repay 1.16 / derisk 1.09 / emergency 1.05.
  const at125 = ladderFor(1.25);
  assert.equal(alertRungFor(1.22, at125)?.id, "warn");
  assert.equal(alertRungFor(1.15, at125)?.id, "repay");
  assert.equal(alertRungFor(1.08, at125)?.id, "derisk");
  assert.equal(alertRungFor(1.04, at125)?.id, "emergency");
});

test("alertRungFor never invents a threshold — it is exactly HF_LADDER from @zyo/shared", () => {
  for (const r of HF_LADDER) {
    assert.equal(alertRungFor(r.hf - 0.001)?.id, r.id);
  }
});

test("shouldNotify: fires once per distinct rung id, not on every poll of the same rung", () => {
  const warn = HF_LADDER.find((r) => r.id === "warn")!;
  const repay = HF_LADDER.find((r) => r.id === "repay")!;
  assert.equal(shouldNotify(warn, null), true);
  assert.equal(shouldNotify(warn, "warn"), false); // already notified for this rung
  assert.equal(shouldNotify(repay, "warn"), true); // worsened to a new rung
  assert.equal(shouldNotify(null, "warn"), false); // recovered — nothing to notify
});

test("N-MED-2: bannerStateFor — a failed read is an 'unreadable' alert, a rung is a rung, healthy is nothing", () => {
  assert.deepEqual(bannerStateFor(null), { kind: "unreadable" });
  assert.deepEqual(bannerStateFor(undefined), { kind: "unreadable" });
  assert.deepEqual(bannerStateFor(Number.NaN), { kind: "unreadable" });
  assert.equal(bannerStateFor(2.0), null);
  assert.equal(bannerStateFor(Number.POSITIVE_INFINITY), null, "no debt is healthy, not unreadable");
  const s = bannerStateFor(1.06); // derisk band of the 1.13 floor's ladder: [1.05, 1.07)
  assert.equal(s?.kind, "rung");
  assert.equal(s?.kind === "rung" ? s.rung.id : null, "derisk");
});

test("A4: the banner runs the POSITION's ladder when given one — on a 1.30 entry, 1.45 is no alert and 1.26 is the warn rung; the floor's ladder stays the default", () => {
  const own = ladderFor(1.3);
  assert.equal(alertRungFor(1.45, own), null);
  assert.equal(alertRungFor(1.26, own)?.id, "warn");
  assert.equal(alertRungFor(1.18, own)?.id, "repay");
  assert.deepEqual(bannerStateFor(1.26, own), { kind: "rung", rung: own[0] });
  assert.equal(bannerStateFor(1.45, own), null);
  assert.equal(alertRungFor(1.1)?.id, "warn", "without a ladder: HF_LADDER, the 1.13 floor's");
  assert.equal(alertRungFor(1.45), null, "1.45 is healthy on the floor's ladder");
});
