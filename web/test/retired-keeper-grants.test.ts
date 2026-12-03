// RT-20261126-14: rotating the Base keeper key leaves every grant to the old key live; the web read grantOf for the
// current keeper only and said "no permission". The retired keys are pinned at build (NEXT_PUBLIC_OILSKIN_RETIRED_KEEPERS),
// each one's grant is read, and the dashboard shows a live one and offers revokeAll.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseRetiredKeepers } from "../lib/keeper";
import { readRetiredKeeperGrants, type ReadClient } from "../lib/reads";
import { bannedWordsIn } from "../lib/copy";

const OLD = "0x1111111111111111111111111111111111111111" as const;
const OLDER = "0x3333333333333333333333333333333333333333" as const;
const CURRENT = "0x9999999999999999999999999999999999999999" as const;
const ACCOUNT = "0x2222222222222222222222222222222222222222" as const;
const ROUTER = "0x4444444444444444444444444444444444444444" as const;
const NOW = 1_800_000_000;

test("parseRetiredKeepers: addresses only, de-duplicated, never the current keeper; a malformed entry is named", () => {
  const r = parseRetiredKeepers(` ${OLD}, ${OLD.toUpperCase().replace("0X", "0x")},${CURRENT}, not-an-address,, ${OLDER}`, CURRENT);
  assert.deepEqual(r.keepers, [OLD, OLDER]);
  assert.deepEqual(r.malformed, ["not-an-address"]);
  assert.deepEqual(parseRetiredKeepers("", CURRENT), { keepers: [], malformed: [] });
});

function client(rows: Record<string, unknown>): ReadClient {
  return {
    async multicall() {
      throw new Error("no multicall3");
    },
    async readContract(c: { functionName: string; args?: readonly unknown[] }) {
      assert.equal(c.functionName, "grantOf");
      const v = rows[String(c.args?.[0]).toLowerCase()];
      if (v instanceof Error) throw v;
      return v;
    },
    async getCode() {
      return "0x60";
    },
  } as unknown as ReadClient;
}

test("RT-20261126-14: a retired key's live grant is reported; an expired or revoked one is not; an unreadable one is unread", async () => {
  const r = await readRetiredKeeperGrants(
    client({
      [OLD]: [true, 0n, 0n, 86_400, NOW + 3_600, NOW - 100, true],
      [OLDER]: new Error("HTTP 429"),
    }),
    ACCOUNT,
    ROUTER,
    [OLD, OLDER],
    NOW,
  );
  assert.deepEqual(r.live, [{ keeper: OLD, expiry: NOW + 3_600 }]);
  assert.deepEqual(r.unread, [OLDER]);
  const quiet = await readRetiredKeeperGrants(client({ [OLD]: [true, 0n, 0n, 86_400, NOW - 1, 0, true], [OLDER]: [false, 0n, 0n, 0, NOW + 10, 0, false] }), ACCOUNT, ROUTER, [OLD, OLDER], NOW);
  assert.deepEqual(quiet, { live: [], unread: [] });
});

test("RT-20261126-14: the dashboard shows a retired key's live grant and offers revoke-all", () => {
  const DASH = readFileSync(join(__dirname, "..", "app", "dashboard", "page.tsx"), "utf8");
  const at = DASH.indexOf('data-testid="retired-keeper-grant"');
  assert.ok(at > 0);
  const banner = DASH.slice(at, DASH.indexOf('data-testid="retired-keeper-revoke"', at) + 200);
  assert.match(banner, /retired\.live\.map/);
  assert.match(banner, /Whoever holds that key can still act on your positions/);
  assert.match(banner, /setAction\(\{ kind: "revoke" \}\)/);
  assert.deepEqual(bannedWordsIn(banner), []);
  assert.match(DASH, /useRetiredKeeperGrants\(/);
});
