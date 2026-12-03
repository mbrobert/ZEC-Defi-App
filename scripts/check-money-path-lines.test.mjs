// RT-20261128-13: the Money-path line check, against a synthetic `git log` (no repository is read).
//   node --test scripts/check-money-path-lines.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { findMissing, isMoneyPath, main } from "./check-money-path-lines.mjs";

const commit = (sha, body, files) => `\0${sha}\x01${body}\x02\n${files.join("\n")}\n`;

test("the two commits the row names would have been flagged: a7f8bf4 (shared venue map) and afca338 (Solana review)", () => {
  const log =
    commit("a7f8bf45ad9459e1f1ee3985adf9ac4402faf252", "cbZEC wizard P1: pin the Morpho cbZEC/USDC market\n\nCo-Authored-By: x", ["packages/shared/src/base.ts", "packages/shared/src/collateral.ts", "docs/TESTING.md"]) +
    commit("afca338e4256ab0277e96820c826512088af55fa", "Solana open: the review states the whole loan's health\n", ["web/lib/solana/plan.ts", "web/app/solana/new/page.tsx"]) +
    commit("1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "Router: x\n\nMoney-path: yes\nFixes: RT-1", ["contracts/src/router/StrategyRouter.sol"]) +
    commit("2222222aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "Docs only\n", ["docs/RISKS.md", "README.md"]) +
    commit("3333333aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "Keeper log wording\n\nMoney-path: no — log text only", ["agent/src/log.ts"]);
  const m = findMissing(log);
  assert.deepEqual(m.map((x) => x.sha), ["a7f8bf4", "afca338"]);
  assert.deepEqual(m[1].files, ["web/lib/solana/plan.ts", "web/app/solana/new/page.tsx"]);
});

test("money paths: contracts, the deploy script, the keeper, the program, the signing web and shared's venue/route modules; not docs or tests", () => {
  for (const f of ["contracts/src/venues/MorphoBlueVenue.sol", "contracts/script/Deploy.s.sol", "agent/src/solana/dispatcher.ts", "solana/programs/oilskin/src/instructions/borrow.rs", "packages/shared/src/cctp.ts", "web/lib/execute.ts", "web/lib/solana/execute.ts", "web/components/wizard/CollateralStep.tsx"]) assert.ok(isMoneyPath(f), f);
  for (const f of ["docs/MASTER-PLAN.md", "web/test/solana-account-health.test.ts", "contracts/test/Deploy.t.sol", "packages/shared/src/copy.ts", "web/lib/format.ts"]) assert.ok(!isMoneyPath(f), f);
});

test("main: exit 1 with the offenders listed, 0 when clean, 2 without a range or on a git error", () => {
  const out = [];
  assert.equal(main(["a..b"], (l) => out.push(l), () => commit("a7f8bf45ad9459e1f1ee3985adf9ac4402faf252", "x\n", ["agent/src/keeper.ts"])), 1);
  assert.match(out.join("\n"), /a7f8bf4 x\n    no "Money-path: yes" line, touches agent\/src\/keeper\.ts/);
  assert.equal(main(["a..b"], () => {}, () => commit("b".repeat(40), "y\n\nMoney-path: yes", ["agent/src/keeper.ts"])), 0);
  assert.equal(main([], () => {}), 2);
  assert.equal(main(["a..b"], () => {}, () => { throw new Error("bad revision"); }), 2);
});
