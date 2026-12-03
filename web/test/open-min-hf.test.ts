/**
 * RT-20261126-23: the minimum health factor the owner signs into an open (`openMinHfWad`) and the sign-time price
 * re-check (`signTimeHfRefusal`). The red-team proof is redteam-wizard-landed-hf.test.ts; these pin the cushion and
 * that an ordinary tick inside it does not stop the open.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { BASE_TOKENS } from "@zyo/shared";
import { AAVE_LIKE_CUSHION_BPS, openMinHfWad, type OpenPlanInput } from "../lib/plan";
import { CBZEC_SIZING_MARGIN_BPS } from "../lib/cbzec";
import { signTimeHfRefusal, type RunContext } from "../lib/execute";

test("openMinHfWad: the HF shown less the founder's cushion (1 % cbBTC / WETH, 1.3 % cbZEC); none given = 0", () => {
  assert.equal(AAVE_LIKE_CUSHION_BPS, 100);
  assert.equal(CBZEC_SIZING_MARGIN_BPS, 130n);
  assert.equal(openMinHfWad({ collateral: "cbBTC", entryHf: 1.55 }), 1_534_500_000_000_000_000n);
  assert.equal(openMinHfWad({ collateral: "WETH", entryHf: 1.55 }), 1_534_500_000_000_000_000n);
  assert.equal(openMinHfWad({ collateral: "cbZEC", entryHf: 1.55 }), 1_529_850_000_000_000_000n);
  assert.equal(openMinHfWad({ collateral: "cbBTC", entryHf: 1.55, minEntryHf: 1.3 }), 1_287_000_000_000_000_000n, "minEntryHf wins");
  assert.equal(openMinHfWad({ collateral: "cbBTC" }), 0n);
  assert.equal(openMinHfWad({ collateral: "cbBTC", entryHf: Number.POSITIVE_INFINITY }), 0n, "no loan, no minimum");
});

// 1 cbBTC at $80,000, LT 78 %: 62,400 of borrowing value; 40,258.06 USDC lands at HF 1.55.
const PRICE_8DP = 8_000_000_000_000n;
const input = (over: Partial<OpenPlanInput> = {}): OpenPlanInput =>
  ({ collateral: "cbBTC", collateralAmount: "1", borrowUsdc: 40_258.064516, entryHf: 1.55, ...over }) as OpenPlanInput;
const ctxAt = (price: bigint | Error): RunContext =>
  ({
    read: {
      multicall: async () => {
        throw new Error("no multicall");
      },
      readContract: async (a: { functionName: string; args?: readonly unknown[] }) => {
        assert.equal(String(a.args?.[0]).toLowerCase(), BASE_TOKENS.cbBTC.address.toLowerCase());
        if (a.functionName === "getAssetPrice") {
          if (price instanceof Error) throw price;
          return price;
        }
        if (a.functionName === "getReserveConfigurationData") return [8n, 7300n, 7800n, 10750n, 5000n, true, true, false, true, false];
        throw new Error(`unexpected ${a.functionName}`);
      },
    },
  }) as unknown as RunContext;

test("signTimeHfRefusal: a tick inside the cushion goes ahead; a fall past it, or an unreadable price, stops before any prompt", async () => {
  assert.equal(await signTimeHfRefusal(ctxAt(PRICE_8DP), input()), null, "at the reviewed price");
  assert.equal(await signTimeHfRefusal(ctxAt((PRICE_8DP * 995n) / 1000n), input()), null, "0.5 % lower: inside the 1 % cushion");
  assert.match((await signTimeHfRefusal(ctxAt((PRICE_8DP * 97n) / 100n), input())) ?? "", /price has moved since you reviewed this loan: .* 1\.50, under the 1\.55 you reviewed\. Nothing was signed/);
  assert.match((await signTimeHfRefusal(ctxAt(new Error("rpc")), input())) ?? "", /could not be re-read just now/);
  assert.equal(await signTimeHfRefusal(ctxAt(new Error("never asked")), input({ entryHf: undefined })), null, "no HF given: nothing to check");
  assert.equal(await signTimeHfRefusal(ctxAt(new Error("never asked")), input({ collateral: "cbZEC" })), null, "cbZEC has its own fresh lane check");
});
