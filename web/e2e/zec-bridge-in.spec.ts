/**
 * The in-app ZEC bridge-in on /onboard (`components/ZecBridgeIn.tsx`, MASTER-PLAN D16).
 *
 * Under the main config (flag OFF, how it ships) this checks the step is absent. Under
 * `playwright.zec-entry.config.ts` (flag ON) it drives the step in a real browser with:
 *  - a test Solana wallet registered through the Wallet Standard, which connects and refuses to sign;
 *  - every request to NEAR Intents and to the yield service answered here, from the bridge's own
 *    responses recorded live on 2026-11-23 (`docs/research/near-intents-quotes-2026-11-23.json`).
 * A request to the bridge that no route answered fails the test, so nothing reaches the live service
 * and no real deposit address is ever issued.
 */
import { test, expect, type Page, type Route } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PublicKey } from "@solana/web3.js";

const FLAG_ON = process.env.E2E_ZEC_ENTRY === "1";
const RECORDED = JSON.parse(readFileSync(join(__dirname, "..", "..", "docs", "research", "near-intents-quotes-2026-11-23.json"), "utf8"));
const DRY_ONE_ZEC = RECORDED.results.find((r: { label: string }) => r.label === "in: 1 ZEC -> Solana ZEC");
const TOO_LOW = RECORDED.results.find((r: { label: string }) => r.label === "in: 0.001 ZEC -> Solana ZEC");
// Public addresses only: the 1Click specification's example wallet and Zcash test vectors.
const WALLET = "13QkxhNMrTPxoCkRdYdJ65tFuwXPhL5gLS2Z5Nr6gjRK";
const REFUND_T1 = "t1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs";
const DEPOSIT_T3 = "t3JZcvsuaXE6ygokL4XUiZSTrQBUoPYFnXJ";
const BRIDGE = "https://1click.chaindefuser.com";
const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type", "content-type": "application/json" };

/** A Wallet Standard wallet that connects to WALLET and signs nothing. Registered before the page's own scripts run. */
async function registerTestWallet(page: Page) {
  const publicKey = Array.from(new PublicKey(WALLET).toBytes());
  await page.addInitScript(
    ({ address, publicKey }) => {
      const chains = ["solana:mainnet", "solana:devnet", "solana:testnet", "solana:localnet"];
      const account = { address, publicKey: new Uint8Array(publicKey), chains, features: ["solana:signTransaction"], label: "e2e" };
      const listeners: ((p: unknown) => void)[] = [];
      const wallet: Record<string, unknown> = {
        version: "1.0.0",
        name: "E2E Test Wallet",
        icon: "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxIDEiLz4=",
        chains,
        accounts: [] as unknown[],
        features: {
          "standard:connect": {
            version: "1.0.0",
            connect: async () => {
              wallet.accounts = [account];
              listeners.forEach((l) => l({ accounts: wallet.accounts }));
              return { accounts: wallet.accounts };
            },
          },
          "standard:disconnect": { version: "1.0.0", disconnect: async () => void (wallet.accounts = []) },
          "standard:events": {
            version: "1.0.0",
            on: (_event: string, l: (p: unknown) => void) => {
              listeners.push(l);
              return () => listeners.splice(listeners.indexOf(l), 1);
            },
          },
          "solana:signTransaction": {
            version: "1.0.0",
            supportedTransactionVersions: ["legacy", 0],
            signTransaction: async () => {
              throw new Error("the e2e wallet signs nothing");
            },
          },
        },
      };
      const callback = ({ register }: { register: (w: unknown) => void }) => register(wallet);
      try {
        window.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", { detail: callback }));
      } catch {
        /* the app has not loaded yet; it will ask */
      }
      window.addEventListener("wallet-standard:app-ready", (e) => callback((e as CustomEvent).detail));
    },
    { address: WALLET, publicKey },
  );
}

type Bridge = {
  /** What the real (dry:false) quote answers with, on top of the recorded dry response. */
  real?: Record<string, unknown>;
  /** The status endpoint's answer. */
  status?: { code: number; body: unknown };
  /** Answer the preview with the recorded "too low" refusal instead. */
  refusePreview?: boolean;
};

/** Route the yield service's readiness question and every request to the bridge. Returns what the bridge was asked. */
async function routeAll(page: Page, readiness: unknown, bridge: Bridge = {}) {
  const asked: { method: string; url: string; body: Record<string, unknown> | null }[] = [];
  const unanswered: string[] = [];
  page.on("request", (r) => {
    if (r.url().startsWith(BRIDGE) && r.method() !== "OPTIONS" && !asked.some((a) => a.url === r.url() && a.method === r.method())) unanswered.push(r.url());
  });
  await page.route("**/v1/entry-readiness", (route) => route.fulfill({ status: 200, headers: CORS, body: JSON.stringify(readiness) }));
  await page.route(`${BRIDGE}/**`, async (route: Route) => {
    const req = route.request();
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: { ...CORS, "access-control-allow-methods": "GET,POST" } });
    const body = req.postData() ? (JSON.parse(req.postData() as string) as Record<string, unknown>) : null;
    asked.push({ method: req.method(), url: req.url(), body });
    const url = new URL(req.url());
    if (url.pathname === "/v0/quote" && body) {
      if (body.dry === true && bridge.refusePreview) return route.fulfill({ status: TOO_LOW.httpStatus, headers: CORS, body: JSON.stringify(TOO_LOW.response) });
      // The service echoes the request it was sent: so does this answer, as recorded live.
      const answer = JSON.parse(JSON.stringify(DRY_ONE_ZEC.response));
      Object.assign(answer.quoteRequest, body);
      if (body.dry === false) Object.assign(answer.quote, { depositAddress: DEPOSIT_T3, deadline: new Date(Date.now() + 2 * 3600e3).toISOString() }, bridge.real ?? {});
      return route.fulfill({ status: 201, headers: CORS, body: JSON.stringify(answer) });
    }
    if (url.pathname === "/v0/status") {
      const s = bridge.status ?? { code: 200, body: statusBody("PENDING_DEPOSIT") };
      return route.fulfill({ status: s.code, headers: CORS, body: JSON.stringify(s.body) });
    }
    return route.abort();
  });
  return { asked, unanswered };
}

const statusBody = (status: string) => ({
  correlationId: "e2e",
  status,
  updatedAt: new Date().toISOString(),
  quoteResponse: { quote: { depositAddress: DEPOSIT_T3 }, quoteRequest: { recipient: WALLET, refundTo: REFUND_T1, amount: "100000000" } },
  swapDetails: { intentHashes: [], nearTxHashes: [], originChainTxHashes: [], destinationChainTxHashes: [] },
});

const READY = { ready: true, blockedBy: null, reason: "" };

async function openStep(page: Page) {
  await page.goto("/onboard");
  await page.getByTestId("zec-origin").locator('[data-origin="zcash-address"]').click();
}

async function connectAndFill(page: Page, amount = "1") {
  const step = page.getByTestId("zec-bridge-in");
  await expect(step).toHaveAttribute("data-state", "open");
  // The adapter's own button (it does not carry our test id); its label before a wallet is chosen.
  await step.getByRole("button", { name: /select wallet/i }).click();
  await page.getByRole("button", { name: /E2E Test Wallet/ }).click();
  // autoConnect is off (SolanaProviders): choosing a wallet selects it, and the same button then connects.
  const connect = step.getByRole("button", { name: /^connect$/i });
  if (await connect.isVisible().catch(() => false)) await connect.click();
  await expect(step.getByTestId("zec-in-recipient")).toHaveText(WALLET);
  await step.locator("#zec-in-amount").fill(amount);
  await step.locator("#zec-in-refund").fill(REFUND_T1);
  await expect(step.getByTestId("zec-in-refund-note")).toHaveAttribute("data-accepted", "yes");
  return step;
}

/**
 * NOT YET RUNNING (2026-11-23): the four tests below need the test wallet to CONNECT. It registers
 * through the Wallet Standard and the adapter's modal lists and selects it, but the component never
 * sees a public key (autoConnect is off in SolanaProviders; clicking "Connect" afterwards did not
 * help either). Two attempts, then stopped per MASTER-PLAN §8 rule 5. Next step: check that the
 * registered wallet passes the adapter's `isWalletAdapterCompatibleStandardWallet`, or drive
 * `useWallet().connect()` directly. The scenarios themselves are covered at unit level in
 * web/test/redteam-entry.test.ts.
 */
const WALLET_PENDING = "the e2e test wallet does not connect yet; see the note above";

test.describe("the in-app ZEC bridge-in", () => {
  test("flag off (how it ships): the step is absent from /onboard, not greyed out", async ({ page }) => {
    test.skip(FLAG_ON, "this build has the flag on");
    let bridgeAsked = false;
    page.on("request", (r) => (bridgeAsked ||= r.url().startsWith(BRIDGE)));
    await openStep(page);
    await expect(page.getByTestId("zec-routes")).toBeVisible();
    await expect(page.getByTestId("zec-bridge-in")).toHaveCount(0);
    expect(bridgeAsked).toBe(false);
  });

  test("closed facts lock: the reason is shown and the bridge is never asked", async ({ page }) => {
    test.skip(!FLAG_ON, "needs playwright.zec-entry.config.ts (flag on)");
    const { asked, unanswered } = await routeAll(page, { ready: false, blockedBy: "facts-missing", reason: "Bridging ZEC in from here is not switched on (e2e)." });
    await openStep(page);
    const step = page.getByTestId("zec-bridge-in");
    await expect(step).toHaveAttribute("data-state", "closed");
    await expect(step.getByTestId("zec-bridge-in-closed")).toHaveText("Bridging ZEC in from here is not switched on (e2e).");
    await expect(step.locator("input")).toHaveCount(0);
    expect(asked).toHaveLength(0);
    expect(unanswered).toHaveLength(0);
  });

  test("preview → acknowledge → the deposit address, whole, with its deadline in UTC and the bridge's status", async ({ page }) => {
    test.skip(!FLAG_ON, "needs playwright.zec-entry.config.ts (flag on)");
    test.fixme(true, WALLET_PENDING);
    await registerTestWallet(page);
    const { asked, unanswered } = await routeAll(page, READY);
    await openStep(page);
    const step = await connectAndFill(page);

    await step.getByTestId("zec-in-preview").click();
    const figures = step.getByTestId("zec-in-preview-figures");
    await expect(figures).toContainText("0.99998745 ZEC");
    await expect(figures).toContainText("0.98998757 ZEC");
    await expect(step).toContainText("an allowance Oilskin asks for");
    await expect(step.getByTestId("route-unverified")).toBeVisible();
    await expect(step.getByTestId("zec-in-screening")).toBeVisible();
    // The preview issued nothing, and the button waits for the acknowledgement.
    await expect(step.getByTestId("zec-in-deposit-address")).toHaveCount(0);
    await expect(step.getByTestId("zec-in-issue")).toBeDisabled();
    await step.getByTestId("zec-in-ack").check();
    await step.getByTestId("zec-in-issue").click();

    await expect(step).toHaveAttribute("data-state", "issued");
    await expect(step.getByTestId("zec-in-real-figures")).toContainText("0.99998745 ZEC");
    const address = step.getByTestId("zec-in-deposit-address");
    await expect(address).toHaveText(DEPOSIT_T3);
    // Whole on screen: not clipped by its box, at either viewport.
    const clipped = await address.evaluate((el) => el.scrollWidth > el.clientWidth + 1);
    expect(clipped).toBe(false);
    await expect(step.getByTestId("zec-in-send")).toContainText("send exactly 1 ZEC");
    await expect(step.getByTestId("zec-in-deadline")).toContainText("UTC");
    await expect(step.getByTestId("zec-in-status")).toHaveAttribute("data-status", "PENDING_DEPOSIT", { timeout: 20_000 });
    // Inputs are locked to the issued quote.
    await expect(step.locator("#zec-in-amount")).toBeDisabled();

    // What the bridge was asked: a dry preview, a real quote for the same request, then the status of that address.
    expect(asked.map((a) => `${a.method} ${new URL(a.url).pathname}`)).toEqual(["POST /v0/quote", "POST /v0/quote", "GET /v0/status"]);
    const [preview, real] = asked;
    expect(preview.body?.dry).toBe(true);
    expect(real.body?.dry).toBe(false);
    for (const k of ["amount", "refundTo", "recipient", "originAsset", "destinationAsset", "slippageTolerance"]) expect(real.body?.[k]).toEqual(preview.body?.[k]);
    expect(real.body?.recipient).toBe(WALLET);
    expect(real.body?.refundTo).toBe(REFUND_T1);
    expect(new URL(asked[2].url).searchParams.get("depositAddress")).toBe(DEPOSIT_T3);
    expect(unanswered).toHaveLength(0);
  });

  test("a real quote worse than the preview keeps its address back until the holder accepts its numbers", async ({ page }) => {
    test.skip(!FLAG_ON, "needs playwright.zec-entry.config.ts (flag on)");
    test.fixme(true, WALLET_PENDING);
    await registerTestWallet(page);
    const { unanswered } = await routeAll(page, READY, { real: { amountOut: "90000000", minAmountOut: "89100000" } });
    await openStep(page);
    const step = await connectAndFill(page);
    await step.getByTestId("zec-in-preview").click();
    await step.getByTestId("zec-in-ack").check();
    await step.getByTestId("zec-in-issue").click();

    await expect(step.getByTestId("zec-in-worse")).toBeVisible();
    await expect(step.getByTestId("zec-in-real-figures")).toContainText("0.9 ZEC");
    await expect(step.getByTestId("zec-in-deposit-address")).toHaveCount(0);
    await step.getByTestId("zec-in-ack-real").check();
    await expect(step.getByTestId("zec-in-deposit-address")).toHaveText(DEPOSIT_T3);
    expect(unanswered).toHaveLength(0);
  });

  test("the bridge disowns the address: the send prompt and the copy button go, and it says do not send", async ({ page }) => {
    test.skip(!FLAG_ON, "needs playwright.zec-entry.config.ts (flag on)");
    test.fixme(true, WALLET_PENDING);
    await registerTestWallet(page);
    const miss = RECORDED.results.find((r: { label: string }) => r.label.startsWith("status:"));
    await routeAll(page, READY, { status: { code: miss.httpStatus, body: miss.response } });
    await openStep(page);
    const step = await connectAndFill(page);
    await step.getByTestId("zec-in-preview").click();
    await step.getByTestId("zec-in-ack").check();
    await step.getByTestId("zec-in-issue").click();
    await expect(step.getByTestId("zec-in-send")).toBeVisible();
    await expect(step.getByTestId("zec-in-do-not-send")).toContainText("Do not send ZEC to it", { timeout: 20_000 });
    await expect(step.getByTestId("zec-in-send")).toHaveCount(0);
    await expect(step.getByRole("button", { name: "Copy the address" })).toHaveCount(0);
  });

  test("the bridge's minimum is shown in ZEC, not in its base units", async ({ page }) => {
    test.skip(!FLAG_ON, "needs playwright.zec-entry.config.ts (flag on)");
    test.fixme(true, WALLET_PENDING);
    await registerTestWallet(page);
    await routeAll(page, READY, { refusePreview: true });
    await openStep(page);
    const step = await connectAndFill(page, "0.001");
    await step.getByTestId("zec-in-preview").click();
    await expect(step.getByTestId("zec-in-refused")).toHaveText("The bridge will not take less than 0.00132 ZEC.");
  });
});
