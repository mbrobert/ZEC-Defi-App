// Red team pass 13 (ops): files that sign, pin what is signed, or check where a user's ZEC goes, which the Money-path
// line check (scripts/check-money-path-lines.mjs, e463cf4) does not count as money paths. Synthetic git log only.
//   node --test scripts/redteam-wf-ops-2.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { findMissing, isMoneyPath } from "./check-money-path-lines.mjs";

const commit = (sha, body, files) => `\0${sha}\x01${body}\x02\n${files.join("\n")}\n`;

// Each of these sits on a signing path (CLAUDE.md "money paths ... deposit addresses"):
const SIGNING_FILES = [
  "web/lib/env.ts", // deploymentPins()/cbzecPins(): the router/venue addresses the web signs over (RT-8 fix)
  "web/app/dashboard/page.tsx", // useWriteContract: the Base exits and closes
  "web/app/solana/page.tsx", // wallet.sendTransaction: the Solana exits
  "packages/shared/src/zcashAddress.ts", // the only checksum check on the ZEC address a bridge-out pays
  "web/components/ZecExitStep.tsx", // where the bridge-out address is entered
];

test("ATTACK: a commit that changes only a signing-path file, with no Money-path line, is flagged", () => {
  const missing = findMissing(commit("a".repeat(40), "Tidy copy", SIGNING_FILES));
  assert.equal(missing.length, 1, `not flagged; isMoneyPath: ${SIGNING_FILES.map((f) => `${f}=${isMoneyPath(f)}`).join(", ")}`);
});

test("CONTROL: the same commit touching web/lib/execute.ts is flagged", () => {
  assert.equal(findMissing(commit("b".repeat(40), "Tidy copy", ["web/lib/execute.ts"])).length, 1);
});
