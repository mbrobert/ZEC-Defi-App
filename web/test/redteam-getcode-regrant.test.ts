/**
 * Red-team proof, finding RT-20261124-16 (hunt 2026-11-24): a failed eth_getCode reads a returning user's DEPLOYED account
 * as "not deployed", so /new sizes the keeper re-grant from zero debt, skips the live-grant read and drops every
 * held position's budget line (the RT-20261124-1 / FS-4 outcome, reached through a different dropped read).
 *
 * Attacker: none needed beyond one rate-limited / timed-out eth_getCode on the app's public Base RPC (or a lying
 * RPC that answers getCode with an error for the account only). readAccount swallows the failure
 * (`getCode(...).catch(() => undefined)` → deployed = false) and returns a normal-looking read; grantDebtUsd then
 * answers { usd: 0 } before its "Aave did not answer" refusal, and /new's FS-4 guards (lpUnreadable, heldPools,
 * grantSizingComplete, runOpen's live-grant read) are all gated on that same `deployed` flag.
 *
 * Passing = the attack fails: an unreadable account code is either a thrown read or a read that grantDebtUsd
 * refuses to size from — never a confident "not deployed, zero debt".
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { BASE_TOKENS } from "@zyo/shared";
import { readAccount, readMarket, type AccountRead, type ReadClient } from "../lib/reads";
import { grantDebtUsd } from "../lib/keeper";
import { DEMO_MARKET } from "../lib/demo";

const OWNER = "0x1111111111111111111111111111111111111111" as const;
const FACTORY = "0x3333333333333333333333333333333333333333" as const;
const ACCOUNT = "0x2222222222222222222222222222222222222222" as const;

// --- minimal copy of web/test/reads.test.ts's fakeClient world (demo snapshot words) ---
const CFG = {
  cbBTC: [8n, 7300n, 7800n, 10750n, 5000n, true, true, false, true, false],
  WETH: [18n, 8000n, 8300n, 10500n, 1500n, true, true, false, true, false],
  USDC: [6n, 7500n, 7800n, 10500n, 1000n, true, true, false, true, false],
  cbZEC: [0n, 0n, 0n, 0n, 0n, false, false, false, false, false],
} as const;
const ray = (pct: number) => BigInt(Math.round(pct * 1e6)) * 10n ** 19n;
const DATA = {
  cbBTC: [0n, 0n, 0n, 0n, 0n, ray(DEMO_MARKET.reserves.cbBTC!.supplyAprPct), ray(DEMO_MARKET.reserves.cbBTC!.variableBorrowAprPct), 0n, 0n, 0n, 0n, 0n],
  WETH: [0n, 0n, 0n, 0n, 0n, ray(DEMO_MARKET.reserves.WETH!.supplyAprPct), ray(DEMO_MARKET.reserves.WETH!.variableBorrowAprPct), 0n, 0n, 0n, 0n, 0n],
  USDC: [0n, 0n, 0n, 0n, 0n, ray(DEMO_MARKET.reserves.USDC!.supplyAprPct), ray(DEMO_MARKET.reserves.USDC!.variableBorrowAprPct), 0n, 0n, 0n, 0n, 0n],
  cbZEC: [0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n],
} as const;
const e8 = (usd: number) => BigInt(Math.round(usd * 1e8));
const e6 = (usdc: number) => BigInt(Math.round(usdc * 1e6));
const PRICE = { cbBTC: e8(DEMO_MARKET.reserves.cbBTC!.priceUsd), WETH: e8(DEMO_MARKET.reserves.WETH!.priceUsd), USDC: 100_000_000n, cbZEC: 0n } as const;
const PX = DEMO_MARKET.reserves.cbBTC!.priceUsd;
// The returning user's real position: 0.5 cbBTC on Aave, borrowed to 40 % LTV.
const AAVE_COLLATERAL_USD = 0.5 * PX;
const AAVE_DEBT_USDC = 0.5 * PX * 0.4;
const AAVE_AVAILABLE_USD = 0.5 * PX * 0.73 - AAVE_DEBT_USDC;

type Sym = keyof typeof CFG;
const symOf = (addr: string): Sym =>
  (Object.keys(BASE_TOKENS) as Sym[]).find((s) => BASE_TOKENS[s as keyof typeof BASE_TOKENS].address.toLowerCase() === addr.toLowerCase())!;

/** The account IS deployed and carries debt; only the getCode answer is under the RPC's control. */
function client(getCode: ReadClient["getCode"]): ReadClient {
  const answer = (c: { address: string; functionName: string; args?: readonly unknown[] }): unknown => {
    const asset = symOf(String(c.args?.[0] ?? ""));
    switch (c.functionName) {
      case "getReserveConfigurationData":
        return [...CFG[asset]];
      case "getReserveData":
        return [...DATA[asset]];
      case "getAssetPrice":
        return PRICE[asset];
      case "balanceOf":
        return 0n;
      case "accountOf":
        return ACCOUNT;
      case "getUserAccountData":
        return [e8(AAVE_COLLATERAL_USD), e8(AAVE_DEBT_USDC), e8(AAVE_AVAILABLE_USD), 7800n, 7300n, 1_950_000_000_000_000_000n];
      case "getUserReserveData": {
        const a = symOf(String(c.args?.[0]));
        if (a === "cbBTC") return [50_000_000n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, true];
        if (a === "USDC") return [0n, 0n, e6(AAVE_DEBT_USDC), 0n, 0n, 0n, 0n, 0n, false];
        return [0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, false];
      }
      default:
        throw new Error(`unexpected ${c.functionName}`);
    }
  };
  return {
    async multicall({ contracts }) {
      return (contracts as { address: string; functionName: string; args?: readonly unknown[] }[]).map((c) => {
        try {
          return { status: "success" as const, result: answer(c) };
        } catch {
          return { status: "failure" as const };
        }
      });
    },
    async readContract(c) {
      return answer(c);
    },
    getCode,
  };
}

const deployedCode: ReadClient["getCode"] = async ({ address }) => (address.toLowerCase() === ACCOUNT ? "0x6080" : "0x");
const rateLimitedCode: ReadClient["getCode"] = async () => {
  throw new Error("HTTP request failed. Status: 429");
};

/** readAccount with the RPC's getCode failing; a thrown read is the safe outcome (useAccountRead → null). */
async function readWithFailedGetCode(): Promise<AccountRead | "threw"> {
  const market = await readMarket(client(deployedCode));
  try {
    return await readAccount(client(rateLimitedCode), OWNER, market, { factory: FACTORY });
  } catch {
    return "threw";
  }
}

test("RT-20261124-16 control: with getCode answering, the same account reads deployed with its real debt", async () => {
  const market = await readMarket(client(deployedCode));
  const good = await readAccount(client(deployedCode), OWNER, market, { factory: FACTORY });
  assert.equal(good.deployed, true);
  const debt = grantDebtUsd(good, 1);
  assert.ok("usd" in debt && Math.abs(debt.usd - AAVE_DEBT_USDC) < 1e-6, "control: the honest read sizes the grant from the whole debt");
});

test("RT-20261124-16: a failed eth_getCode must not size the keeper re-grant from zero debt", async () => {
  const r = await readWithFailedGetCode();
  if (r === "threw") return; // safe: an unreadable account is not "undeployed"
  const debt = grantDebtUsd(r, 1);
  assert.ok(
    "refused" in debt,
    `attacker (one 429 on getCode) made grantDebtUsd size the re-grant from ${JSON.stringify(debt)} for an account carrying ${AAVE_DEBT_USDC.toFixed(2)} USDC of debt — the signed grant's USDC line shrinks to the new borrow only`,
  );
});

test("RT-20261124-16: a failed eth_getCode must not report a deployed account as 'not deployed'", async () => {
  const r = await readWithFailedGetCode();
  if (r === "threw") return; // safe
  assert.notEqual(
    r.deployed,
    false,
    `attacker (one 429 on getCode) made readAccount report deployed=false for ${r.account} — /new then sets accountDeployed=false and grantSizingComplete=true, runOpen skips the live-grant read and account.grant drops every held position's budget line`,
  );
});
