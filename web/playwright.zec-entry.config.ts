import { defineConfig, devices } from "@playwright/test";

/**
 * The in-app ZEC bridge-in (`components/ZecBridgeIn.tsx`, MASTER-PLAN D16) with its flag ON, which
 * only this config builds. Every request to NEAR Intents and to the yield service is answered by the
 * spec from recorded fixtures (`docs/research/near-intents-quotes-2026-11-23.json`); one that is not
 * fails the test. Nothing reaches the live bridge, so no deposit address is ever issued.
 *
 * The main config runs the same spec with the flag off, where it checks the step is absent.
 *
 * Run: cd web && npx playwright test -c playwright.zec-entry.config.ts
 *      Not while another `next dev` runs in this web/ (they share .next).
 */
process.env.E2E_ZEC_ENTRY = "1";

export default defineConfig({
  testDir: "./e2e",
  testMatch: /zec-bridge-in\.spec\.ts$/,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  use: {
    baseURL: process.env.E2E_BASE_URL ?? "http://127.0.0.1:3113",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    { name: "desktop-1360", use: { ...devices["Desktop Chrome"], viewport: { width: 1360, height: 900 } } },
    { name: "phone-390", use: { ...devices["Desktop Chrome"], viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } },
  ],
  webServer: process.env.E2E_BASE_URL
    ? undefined
    : {
        command: "NEXT_PUBLIC_FORCE_DEMO=1 NEXT_PUBLIC_ZEC_ENTRY_ENABLED=1 npx next dev -p 3113 -H 127.0.0.1",
        url: "http://127.0.0.1:3113",
        reuseExistingServer: false,
        timeout: 180_000,
        stdout: "ignore",
        stderr: "pipe",
      },
});
