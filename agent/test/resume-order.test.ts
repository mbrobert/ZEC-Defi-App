/**
 * RT-20261126-11 (Next up 34): the resume order both monitors share — confirms first, then what the keeper can still
 * act on, then last resorts at the attempts cap, each least-recently-tried first.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { lastResortEscalationDue, resumeOrder, resumeSlice, resumeTier } from "../src/monitors/resumeOrder.js";

const at = (s: number) => new Date(Date.UTC(2026, 10, 30, 0, 0, s)).toISOString();
const rec = (key: string, status: string, attempts: number, updatedS: number, seq = 0) => ({ key, status, attempts, updatedAt: at(updatedS), seq });

describe("resumeOrder (RT-20261126-11)", () => {
  it("tiers: SENT/PENDING and open crossings, then under the cap, then at or past it", () => {
    assert.equal(resumeTier(rec("a", "SENT", 9, 0), 3), 0);
    assert.equal(resumeTier(rec("a", "PENDING", 0, 0), 3), 0);
    assert.equal(resumeTier(rec("a", "FAILED", 9, 0), 3, true), 0, "an open crossing");
    assert.equal(resumeTier(rec("a", "REFUSED", 2, 0), 3), 1);
    assert.equal(resumeTier(rec("a", "REFUSED", 3, 0), 3), 2);
    const out = resumeOrder([rec("stuck", "REFUSED", 7, 0), rec("fresh", "REFUSED", 0, 50), rec("confirm", "SENT", 0, 99)], { maxAttempts: 3 });
    assert.deepEqual(out.map((r) => r.key), ["confirm", "fresh", "stuck"]);
  });

  it("inside a tier the least recently tried goes first, then seq", () => {
    const out = resumeOrder([rec("b", "FAILED", 1, 20, 1), rec("a", "FAILED", 1, 10, 2), rec("c", "FAILED", 1, 10, 0)], { maxAttempts: 3 });
    assert.deepEqual(out.map((r) => r.key), ["c", "a", "b"]);
  });

  it("a victim behind 100 stuck last resorts is reached within ⌈101/25⌉ ticks when each resume stamps what it took", () => {
    let t = 1_000;
    const recs = [...Array.from({ length: 100 }, (_, i) => rec(`s${i}`, "REFUSED", 3, i, i)), rec("victim", "REFUSED", 3, 500, 100)];
    let reachedAt = 0;
    for (let tick = 1; tick <= 5 && !reachedAt; tick++) {
      for (const r of resumeOrder(recs, { maxAttempts: 3 }).slice(0, 25)) {
        r.updatedAt = at(t++);
        if (r.key === "victim") reachedAt = tick;
      }
    }
    assert.ok(reachedAt >= 1 && reachedAt <= 5, `reached at tick ${reachedAt}`);
    // And one still under the cap jumps the whole stuck fleet at once.
    const withFresh = [...recs, rec("fresh-victim", "REFUSED", 0, 99_999, 101)];
    assert.equal(resumeOrder(withFresh, { maxAttempts: 3 })[0].key, "fresh-victim");
  });

  it("review F1: tier 1 filled by records that wait for ever (no attempt counted) cannot starve a last resort at the cap", () => {
    let t = 1_000;
    const waiting = Array.from({ length: 60 }, (_, i) => rec(`w${i}`, "REFUSED", 0, 2_000 + i, i));
    const victim = rec("victim-at-cap", "FAILED", 5, 1_500, 100);
    const recs = [...waiting, victim];
    let reachedAt = 0;
    for (let tick = 1; tick <= 6 && !reachedAt; tick++) {
      for (const r of resumeSlice(recs, { maxAttempts: 3, budget: 25 })) {
        r.updatedAt = at(10_000 + t++);
        if (r.key === "victim-at-cap") reachedAt = tick;
      }
    }
    assert.ok(reachedAt >= 1, "the fairness half reaches it");
  });

  it("review F4: crossings stuck open cannot take every slot", () => {
    const open = Array.from({ length: 40 }, (_, i) => rec(`x${i}`, "FAILED", 9, 3_000 + i, i));
    const retry = rec("retry", "REFUSED", 1, 2_000, 99);
    const slice = resumeSlice([...open, retry], { maxAttempts: 3, budget: 10, isOpen: (r) => r.key.startsWith("x") });
    assert.equal(slice.length, 10);
    assert.ok(slice.some((r) => r.key === "retry"), slice.map((r) => r.key).join(","));
  });

  it("resumeSlice takes everything under the budget, in priority order", () => {
    const s = resumeSlice([rec("b", "FAILED", 5, 1), rec("a", "SENT", 0, 2)], { maxAttempts: 3, budget: 25 });
    assert.deepEqual(s.map((r) => r.key), ["a", "b"]);
  });

  it("review F2: a last resort is escalated once, then once per maxAttempts COUNTED attempts — never on a wait", () => {
    assert.equal(lastResortEscalationDue(undefined, 3, 3), true);
    assert.equal(lastResortEscalationDue(3, 3, 3), false, "a waiting refusal: attempts did not move");
    assert.equal(lastResortEscalationDue(3, 5, 3), false);
    assert.equal(lastResortEscalationDue(3, 6, 3), true);
    assert.equal(lastResortEscalationDue(4, 5, 1), true, "max 1: every counted attempt");
    assert.equal(lastResortEscalationDue(5, 5, 0), false, "max 0 behaves as 1, and a wait is still silent");
  });

  it("a budget of one alternates its slot between priority and fairness", () => {
    const recs = [rec("stuck", "REFUSED", 9, 0, 0), rec("fresh", "REFUSED", 0, 0, 1)];
    const tried = new Map<string, number>([["fresh", 5], ["stuck", 1]]);
    const opts = { maxAttempts: 3, budget: 1, lastTried: (r: { key: string }) => tried.get(r.key) ?? -1 };
    assert.deepEqual(resumeSlice(recs, { ...opts, turn: 0 }).map((r) => r.key), ["fresh"], "priority pass");
    assert.deepEqual(resumeSlice(recs, { ...opts, turn: 1 }).map((r) => r.key), ["stuck"], "fairness pass: the least recently tried");
  });
});


describe("Next up 145 (review of adf5262, M2) — an ordinary record that waits never outranks a failing last resort", () => {
  // An owner acting on their own account every block keeps its records refusing `waiting` — never an attempt counted.
  const waiters = Array.from({ length: 6 }, (_, i) => ({ ...rec(`w${i}`, "REFUSED", 0, 2_000 + i, i), waits: true, last: false }));
  const victim = { ...rec("victim-at-cap", "FAILED", 5, 1_500, 100), waits: false, last: true };
  const opts = (budget: number) => ({ maxAttempts: 3, budget, waiting: (r: { waits: boolean }) => r.waits, isLastResort: (r: { last: boolean }) => r.last });

  it("a waiting ordinary record ranks below everything; a waiting last resort keeps its own tier; with no `waiting` the order is today's", () => {
    const o = { maxAttempts: 3, waiting: (r: { waits?: boolean }) => !!r.waits, isLastResort: (r: { last?: boolean }) => !!r.last };
    assert.equal(resumeTier({ ...rec("w", "REFUSED", 0, 0), waits: true, last: false }, 3, false, o), 3);
    assert.equal(resumeTier({ ...rec("lw", "REFUSED", 0, 0), waits: true, last: true }, 3, false, o), 1, "under the cap: tier 1, above every capped one");
    assert.equal(resumeTier({ ...rec("lwc", "REFUSED", 4, 0), waits: true, last: true }, 3, false, o), 2, "at the cap: with the capped ones");
    assert.equal(resumeTier({ ...rec("p", "PENDING", 0, 0), waits: true, last: false }, 3, false, o), 0, "a confirm stays first");
    assert.equal(resumeTier(rec("plain", "REFUSED", 0, 0), 3), 1, "no options: as before");
    const ordered = resumeOrder([...waiters, victim], opts(10));
    assert.equal(ordered[0]!.key, "victim-at-cap", "the failing last resort first");
  });

  it("budget 10, six waiting records: the victim's last resort at the cap is in the PRIORITY half on every tick", () => {
    const recs = [...waiters, victim].map((r) => ({ ...r }));
    for (let tick = 1; tick <= 4; tick++) {
      const slice = resumeSlice(recs, opts(10));
      const priority = slice.slice(0, 5);
      assert.ok(priority.some((r) => r.key === "victim-at-cap"), `tick ${tick}: ${slice.map((r) => r.key)}`);
      slice.forEach((r, i) => (r.updatedAt = at(10_000 + tick * 100 + i)));
    }
  });

  it("before the fix the six waiters held the priority half: the victim had only the fairness half", () => {
    // Pinned against the old behaviour by passing no `waiting` — the order today's code produced.
    const slice = resumeSlice([...waiters, victim].map((r) => ({ ...r })), { maxAttempts: 3, budget: 10 });
    assert.ok(!slice.slice(0, 5).some((r) => r.key === "victim-at-cap"));
  });
});

describe("Next up 145, review of 6fc3586 — a victim's waiting last resort is not demoted below a capped fleet", () => {
  it("40 capped failing last resorts (an outsider's fleet) and the victim's guard-held emergency under the cap: the emergency is in the priority half on every tick", () => {
    const fleet = Array.from({ length: 40 }, (_, i) => ({ ...rec(`s${i}`, "FAILED", 5, 1_000 + i, i), waits: false, last: true }));
    const victim = { ...rec("victim-held", "REFUSED", 0, 3_000, 500), waits: true, last: true };
    const recs = [...fleet, victim];
    const o = { maxAttempts: 3, budget: 10, waiting: (r: { waits: boolean }) => r.waits, isLastResort: (r: { last: boolean }) => r.last };
    for (let tick = 1; tick <= 6; tick++) {
      const slice = resumeSlice(recs, o);
      assert.ok(slice.slice(0, 5).some((r) => r.key === "victim-held"), `tick ${tick}: ${slice.map((r) => r.key)}`);
      slice.forEach((r, i) => (r.updatedAt = at(10_000 + tick * 100 + i)));
    }
  });
});
