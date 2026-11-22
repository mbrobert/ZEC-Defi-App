/** A production build must not talk to a non-https, local or internal service URL. Passing = the attack fails. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { serviceUrlProblem } from "../lib/env";

const P = "production";

test("production: a hosted https service is fine", () => {
  assert.equal(serviceUrlProblem("https://yield.example.org", P), null);
  assert.equal(serviceUrlProblem("https://yield.example.org:8443/base/", P), null);
  assert.equal(serviceUrlProblem("https://8.8.8.8", P), null);
});

test("attack: plain http or another scheme in production → refused", () => {
  for (const u of ["http://yield.example.org", "ws://yield.example.org", "ftp://yield.example.org", "//yield.example.org"]) assert.ok(serviceUrlProblem(u, P), u);
});

test("attack: localhost and loopback in production → refused", () => {
  for (const u of ["https://localhost", "https://localhost:8787", "https://LOCALHOST.", "https://a.localhost", "https://127.0.0.1", "https://127.1.2.3:8787", "https://[::1]", "https://0.0.0.0"]) assert.ok(serviceUrlProblem(u, P), u);
});

test("attack: internal network ranges in production → refused", () => {
  for (const u of ["https://10.0.0.5", "https://172.16.0.1", "https://172.31.255.1", "https://192.168.1.10", "https://169.254.169.254", "https://100.64.0.1", "https://[fd00::1]", "https://[fe80::1]", "https://[::ffff:7f00:1]"]) assert.ok(serviceUrlProblem(u, P), u);
  assert.equal(serviceUrlProblem("https://172.32.0.1", P), null);
});

test("attack: credentials in the URL in production → refused", () => {
  assert.ok(serviceUrlProblem("https://user:pass@yield.example.org", P));
  assert.ok(serviceUrlProblem("https://user@yield.example.org", P));
});

test("attack: an unparseable or empty URL in production → refused", () => {
  for (const u of ["", "not a url", "yield.example.org", "https://"]) assert.ok(serviceUrlProblem(u, P), JSON.stringify(u));
});

test("outside production nothing is refused, so the local service default keeps working", () => {
  for (const env of ["development", "test", undefined]) {
    assert.equal(serviceUrlProblem("http://localhost:8787", env), null);
    assert.equal(serviceUrlProblem("not a url", env), null);
  }
});

test("the default (no env) is the local service, and ENV keeps it outside production", async () => {
  const { ENV } = await import("../lib/env");
  assert.equal(ENV.yieldUrl, "http://localhost:8787");
  assert.equal(ENV.yieldUrlProblem, null);
});
