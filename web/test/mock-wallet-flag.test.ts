/** The test-only mock wallet must not exist in a production build. Passing = the attack fails. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { mockWalletEnabled } from "../lib/mock-wallet-flag";

test("on only for the flag exactly \"1\" in a non-production build", () => {
  assert.equal(mockWalletEnabled({ flag: "1", nodeEnv: "development" }), true);
  assert.equal(mockWalletEnabled({ flag: "1", nodeEnv: "test" }), true);
  assert.equal(mockWalletEnabled({ flag: "1", nodeEnv: undefined }), true);
});

test("attack: near-miss flag values → off", () => {
  for (const flag of ["true", "1 ", " 1", "01", "yes", "", "0", undefined]) assert.equal(mockWalletEnabled({ flag, nodeEnv: "development" }), false, String(flag));
});

test("attack: the flag set on a production build → ignored", () => {
  assert.equal(mockWalletEnabled({ flag: "1", nodeEnv: "production" }), false);
});

test("attack: ship the mock connector in a production bundle → wagmi.ts requires it only inside the build-time guard, and nothing else imports it", () => {
  const web = join(__dirname, "..");
  const wagmi = readFileSync(join(web, "lib/wagmi.ts"), "utf8");
  assert.match(wagmi, /process\.env\.NODE_ENV !== "production" && process\.env\.NEXT_PUBLIC_E2E_MOCK_WALLET === "1"\s*\?[^:]*require\("\.\/e2e-mock-connector"\)/s);
  assert.doesNotMatch(wagmi, /^import .*e2e-mock-connector/m);
  assert.doesNotMatch(wagmi, /from "wagmi\/connectors"/);
  const comp = readFileSync(join(web, "components/E2EMockWalletConnector.tsx"), "utf8");
  assert.doesNotMatch(comp, /e2e-mock-connector/);
});
