/**
 * RT-20261126-31 (Low), the rest of the fix: how `PRICE_MAX_AGE_S_<SYMBOL>` keys are matched to wired feeds.
 * The red team's proof (test/redteam-cbzec-override-env-name.test.ts) covers the documented upper-case cbZEC
 * spelling; this file pins the two refusals the fix adds — a key that names no wired feed, and two spellings of one
 * feed — and that matching ignores case for every feed, not only cbZEC.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ConfigError, loadConfig, readPriceMaxAgeOverrides } from "../src/config.js";
import { buildFeedPolicies } from "../src/engine/feeds.js";
import { AaveReader, aaveAddressesFromShared, reserveSpecsFromShared, venueFeedSpecsFromShared } from "../src/services/chain.js";
import { newMockChain } from "./fixtures.js";

const BASE_ENV = {
  BASE_RPC_URL: "https://rpc.example/v2/TEST",
  ACCOUNT_FACTORY_ADDRESS: "0xFAC70000000000000000000000000000000000AC",
  STORE_PATH: "/var/lib/oilskin/keeper.json",
  DISCOVERY_FROM_BLOCK: "35000000",
};

const OPTS = { fallbackMaxAgeS: 10_800, minMaxAgeS: 300, slack: 2, rounds: 6, minWindowS: 86_400 };

function reader(): { reader: AaveReader; nowS: bigint } {
  const chain = newMockChain();
  return { reader: new AaveReader(chain.publicClient(), aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 500 }, venueFeedSpecsFromShared()), nowS: chain.nowS };
}

describe("RT-20261126-31: PRICE_MAX_AGE_S_<SYMBOL> names a wired feed, in any case", () => {
  it("two keys that differ only in case are refused, by name", () => {
    assert.throws(() => readPriceMaxAgeOverrides({ PRICE_MAX_AGE_S_cbZEC: "3600", PRICE_MAX_AGE_S_CBZEC: "7200" }), (e: unknown) => e instanceof ConfigError && /PRICE_MAX_AGE_S_(cbZEC|CBZEC).*same feed as PRICE_MAX_AGE_S_(cbZEC|CBZEC)/.test((e as Error).message));
    assert.throws(() => loadConfig({ ...BASE_ENV, PRICE_MAX_AGE_S_weth: "600", PRICE_MAX_AGE_S_WETH: "600" }), ConfigError);
  });

  it("a key whose suffix is not letters and digits is refused by name, never skipped (triage reopen, 911335f)", () => {
    for (const key of ["PRICE_MAX_AGE_S_ZEC_USD", "PRICE_MAX_AGE_S_CB_ZEC", "PRICE_MAX_AGE_S_", "PRICE_MAX_AGE_S_cb-ZEC"]) {
      assert.throws(() => readPriceMaxAgeOverrides({ [key]: "3600" }), (e: unknown) => e instanceof ConfigError && e.message.includes(`config ${key}:`) && /names no wired feed/.test(e.message), key);
      assert.throws(() => loadConfig({ ...BASE_ENV, [key]: "3600" }), ConfigError, key);
    }
    // the fallback itself and other variables that only share a prefix are not overrides
    assert.deepEqual(readPriceMaxAgeOverrides({ PRICE_MAX_AGE_S: "300", SOLANA_PRICE_MAX_AGE_S: "60", PRICE_MAX_AGE_S_cbZEC: "7200" }), { cbZEC: 7200 });
  });

  it("a key that names no wired feed stops startup, naming the variable", async () => {
    const { reader: r, nowS } = reader();
    await assert.rejects(
      buildFeedPolicies(r, [...reserveSpecsFromShared(), ...venueFeedSpecsFromShared()], nowS, { ...OPTS, overrides: { CBZE: 3600 } }),
      (e: unknown) => e instanceof ConfigError && /PRICE_MAX_AGE_S_CBZE: names no wired feed/.test((e as Error).message)
    );
  });

  it("a lower-case key bounds an upper-case feed (weth → WETH)", async () => {
    const { reader: r, nowS } = reader();
    const config = loadConfig({ ...BASE_ENV, PRICE_MAX_AGE_S_weth: "999" });
    const rows = await buildFeedPolicies(r, reserveSpecsFromShared(), nowS, { ...OPTS, overrides: config.priceMaxAgeOverridesS });
    const weth = rows.find((x) => x.symbol === "WETH");
    assert.equal(weth?.maxAgeS, 999);
    assert.equal(weth?.source, "override");
  });
});
