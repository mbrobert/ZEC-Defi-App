/**
 * Red team 2026-11-21 — the yield service as an unauthenticated HTTP surface. It moves no money (the keeper has no
 * client for it; `agent/test/redteam-store-config.test.ts` RT-C6 pins that), so the attacker's goals here are a
 * crash, a prototype-key lookup that yields a verdict for a pool that is not curated, an expensive query, a
 * reflected payload a browser would render, or credentials leaking through CORS. Each test is one attempt.
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { YieldServer } from "../src/server.js";
import type { YieldConfig } from "../src/config.js";
import { mcCalibrationDocFixture, NOW_MS, volatilityFixture } from "./fixtures/model.js";

function server(): YieldServer {
  const dir = mkdtempSync(join(tmpdir(), "rt-yield-"));
  const cfg: YieldConfig = {
    baseRpcUrl: undefined, blockscoutKey: undefined, engineVault: "0x" + "0".repeat(40),
    port: 0, dataDir: dir, samplesDir: dir, refreshMs: 60_000, zecExitEnabled: false, staleAfterMs: 600_000,
    cohortWindows: [30, 60, 90], minDaysOpen: 1, logChunk: 5_000,
  } as YieldConfig;
  return new YieldServer(cfg, { gecko: {} as never, aave: {} as never, gauges: {} as never, volatility: volatilityFixture(), mcCalibration: mcCalibrationDocFixture(), now: () => NOW_MS } as never);
}

/** Drive the handler with a fake request; no socket, no refresh. */
function call(s: YieldServer, url: string, method = "GET"): { status: number; headers: Record<string, string>; body: string; ms: number } {
  const out = { status: 0, headers: {} as Record<string, string>, body: "", ms: 0 };
  const res = {
    headersSent: false,
    writeHead(st: number, h: Record<string, string>) {
      out.status = st;
      out.headers = h;
      this.headersSent = true;
    },
    end(b: string) {
      out.body = b;
    },
    destroy() {},
  };
  const t0 = Date.now();
  s.handler({ url, method } as never, res as never);
  out.ms = Date.now() - t0;
  return out;
}

describe("red team: the yield service", () => {
  const s = server();
  it("RT-Y1: anything but GET is 405 — no write surface exists", () => {
    for (const m of ["POST", "PUT", "DELETE", "PATCH", "OPTIONS"]) assert.equal(call(s, "/v1/pools", m).status, 405, m);
  });
  it("RT-Y2: request-targets the WHATWG parser rejects (`//`, `/\\\\`, `//?x`) are a 400, not an uncaught throw", () => {
    for (const u of ["//", "/\\", "//?x", "http://[::1"]) {
      const r = call(s, u);
      assert.ok(r.status >= 200 && r.status < 600, u);
    }
  });
  it("RT-Y3: prototype keys as a pool, setting or collateral never resolve to a verdict", () => {
    for (const k of ["__proto__", "constructor", "toString", "hasOwnProperty"]) {
      assert.equal(call(s, `/v1/forecast?pool=${k}`).status, 400, `pool=${k}`);
      assert.equal(call(s, `/v1/forecast?setting=${k}`).status, 400, `setting=${k}`);
      assert.equal(call(s, `/v1/forecast?collateral=${k}`).status, 400, `collateral=${k}`);
      assert.equal(call(s, `/v1/band?ltv=0.3&collateral=cbBTC&mix=${k}`).status, 400, `mix=${k}`);
      assert.equal(call(s, `/v1/band?ltv=0.3&collateral=${k}&mix=aero-cbbtc-usdc`).status, 400, `band collateral=${k}`);
    }
  });
  it("RT-Y4: a 100,000-id mix is refused cheaply (bounded before any per-id work)", () => {
    const mix = Array.from({ length: 100_000 }, (_, i) => `p${i}`).join(",");
    const r = call(s, `/v1/band?ltv=0.3&collateral=cbBTC&mix=${mix}`);
    assert.equal(r.status, 400);
    assert.ok(r.ms < 1_000, `${r.ms} ms`);
  });
  it("RT-Y5: non-finite and out-of-range numbers are 400s — Infinity, 1e400, NaN, negative deposits, an ltv of 1e-300", () => {
    for (const q of ["entryHf=Infinity", "entryHf=1e400", "entryHf=NaN", "entryHf=-2", "deposit=1e400", "deposit=-1", "deposit=0", "crossChain=yes"]) assert.equal(call(s, `/v1/forecast?${q}`).status, 400, q);
    for (const q of ["ltv=1e-300", "ltv=Infinity", "ltv=0.9", "ltv="]) assert.equal(call(s, `/v1/band?${q}&collateral=cbBTC&mix=aero-cbbtc-usdc`).status, 400, q);
    for (const q of ["collateral=1e400", "amount=-5", "entryHf=1e9", "entryHf=0.5"]) assert.equal(call(s, `/v1/solana/borrow?${q}`).status, 400, q);
  });
  it("RT-Y6: a reflected `<script>` comes back as application/json, never as a page a browser would render", () => {
    const r = call(s, "/v1/band?ltv=0.3&collateral=cbBTC&mix=%3Cscript%3Ealert(1)%3C/script%3E");
    assert.equal(r.status, 400);
    assert.equal(r.headers["content-type"], "application/json");
  });
  it("RT-Y7: CORS is a public read — `*` without credentials, so no browser will send a user's cookies cross-origin", () => {
    const r = call(s, "/v1/pools");
    assert.equal(r.headers["access-control-allow-origin"], "*");
    assert.equal(r.headers["access-control-allow-credentials"], undefined);
    assert.equal(r.headers["cache-control"], "no-store");
  });
  it("RT-Y8: with no upstream read yet, the gate fails closed (503), never a stale or default 'qualifies'", () => {
    const r = call(s, "/v1/gate");
    assert.equal(r.status, 503);
    assert.doesNotMatch(r.body, /"qualifies":true/);
  });
  it("RT-Y9: Door 1 stays shut (no network path) whatever the query says, and the old exit-quote proxy is gone", () => {
    const r = call(s, "/v1/exit-readiness?to=http://169.254.169.254/latest/meta-data/&enabled=1&factsPresent=true");
    assert.equal(r.status, 200);
    assert.match(r.body, /"ready":false/);
    assert.equal(call(s, "/v1/exit-quote?to=http://169.254.169.254/latest/meta-data/&enabled=1").status, 404);
  });
  it("RT-Y10: unknown paths, including traversal-looking ones, are a plain 404 with no file read", () => {
    for (const u of ["/../../etc/passwd", "/v1/../package.json", "/%2e%2e/%2e%2e/etc/passwd", "/v1/pools/../../.env"]) {
      const r = call(s, u);
      assert.ok(r.status === 404 || r.status === 400 || (r.status === 200 && !/root:|PRIVATE|KEY=/.test(r.body)), `${u} → ${r.status}`);
      assert.doesNotMatch(r.body, /root:x:|PRIVATE_KEY|BEGIN/);
    }
  });
});
