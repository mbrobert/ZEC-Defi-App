import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { getAddress } from "viem";
import { BASE_TOKENS, CHAINLINK_FEEDS } from "@zyo/shared";
import { loadConfig } from "../src/config.js";
import { buildFeedPolicies } from "../src/engine/feeds.js";
import { FEED_AGE_FLOORS_S } from "../src/keeper.js";
import { AaveReader, aaveAddressesFromShared, reserveSpecsFromShared, venueFeedSpecsFromShared } from "../src/services/chain.js";
import type { Address } from "../src/types/evm.js";
import { newMockChain } from "./fixtures.js";
import type { MockChain } from "./mockChain.js";

/**
 * RT-20261126-31 (red team, commit 2316a68) — the cbZEC staleness override the code tells the operator to
 * use, `PRICE_MAX_AGE_S_CBZEC` (agent/src/keeper.ts, the FEED_AGE_FLOORS_S comment), is ignored.
 *
 * Attacker: none outside. The party misled is the operator in an incident (a ZEC/USD stall he wants to
 * tighten against, or a quiet stretch he wants to ride through). He sets the variable exactly as the
 * comment spells it. readPriceMaxAgeOverrides (config.ts) keeps the suffix's case, so it is stored under
 * "CBZEC"; buildFeedPolicies (engine/feeds.ts) looks the override up under the exact symbol "cbZEC",
 * misses, and applies the 90,000 s floor with source "floor". No warning names the unmatched key; only
 * the startup policy log row ("source: floor") shows it did not take (refuters' correction: not fully
 * silent). The existing test (venue-feeds.test.ts) hands `{ cbZEC: 7200 }` to buildFeedPolicies directly,
 * so it never goes through the env parser.
 *
 * This test drives the same path keeper.ts does: loadConfig(env) → config.priceMaxAgeOverridesS →
 * buildFeedPolicies(..., { overrides, floorsS: FEED_AGE_FLOORS_S }), over the venue-feeds mock chain.
 *
 * Passing = the attack fails: the documented spelling either takes effect for cbZEC (3,600 s, source
 * "override"), or loadConfig refuses a PRICE_MAX_AGE_S_<X> key that matches no wired feed symbol.
 */

const CBZEC = BASE_TOKENS.cbZEC.address as Address;
const ZEC_FEED = CHAINLINK_FEEDS.ZEC_USD.address as Address;
const ZEC_USD = 700; // a test price, not a fact

// Minimal env loadConfig accepts (copied from agent/test/config.test.ts BASE_ENV); nothing here is read
// from or written to process.env.
const BASE_ENV = {
  BASE_RPC_URL: "https://rpc.example/v2/TEST",
  ACCOUNT_FACTORY_ADDRESS: "0xFAC70000000000000000000000000000000000AC",
  STORE_PATH: "/var/lib/oilskin/keeper.json",
  DISCOVERY_FROM_BLOCK: "35000000",
};

/**
 * The ZEC/USD feed-only row, as venue-feeds.test.ts zecWorld serves it (fresh round, 18 decimals), on its
 * "busy day" (a deviation-driven round every 15 minutes), so the probe alone would give under an hour and
 * the founder's 90,000 s floor is what governs cbZEC — the state the finding describes.
 */
function zecChain(): { chain: MockChain; reader: AaveReader } {
  const chain = newMockChain();
  chain.feedOnly.set(CBZEC.toLowerCase(), {
    symbol: "cbZEC",
    asset: CBZEC,
    decimals: 8,
    liquidationThresholdBps: 0n,
    isActive: false,
    aavePrice: 0n,
    feed: ZEC_FEED,
    heartbeatS: 900n, // busyDay in venue-feeds.test.ts
    chainlink: { roundId: 500n, answer: BigInt(ZEC_USD) * 10n ** 18n, updatedAt: chain.nowS - 60n, answeredInRound: 500n, decimals: 18 },
  });
  const reader = new AaveReader(chain.publicClient(), aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 500 }, venueFeedSpecsFromShared());
  return { chain, reader };
}

/** The policy call keeper.ts makes at startup, with the config's own numbers. */
async function policiesFor(env: Record<string, string>) {
  const config = loadConfig(env);
  const { chain, reader } = zecChain();
  const rows = await buildFeedPolicies(reader, [...reserveSpecsFromShared(), ...venueFeedSpecsFromShared()], chain.nowS, {
    fallbackMaxAgeS: config.priceMaxAgeS,
    minMaxAgeS: config.feedMinMaxAgeS,
    slack: config.feedHeartbeatSlack,
    rounds: config.feedHeartbeatRounds,
    minWindowS: config.feedHeartbeatWindowS,
    overrides: config.priceMaxAgeOverridesS,
    floorsS: FEED_AGE_FLOORS_S,
  });
  return { config, rows, cbzec: rows.find((r) => r.symbol === "cbZEC") };
}

describe("RT-20261126-31: the cbZEC override env name the keeper documents", () => {
  it("control: with no override, cbZEC sits at the 90,000 s floor (the harness reaches the real policy path)", async () => {
    const { cbzec } = await policiesFor({ ...BASE_ENV });
    assert.ok(cbzec, "cbZEC row present");
    assert.equal(cbzec.maxAgeS, 90_000);
    assert.equal(cbzec.source, "floor");
  });

  it("control: the exact-case spelling PRICE_MAX_AGE_S_cbZEC=3600 does take effect", async () => {
    const { cbzec } = await policiesFor({ ...BASE_ENV, PRICE_MAX_AGE_S_cbZEC: "3600" });
    assert.equal(cbzec?.maxAgeS, 3600);
    assert.equal(cbzec?.source, "override");
  });

  it("PRICE_MAX_AGE_S_CBZEC=3600 (the spelling keeper.ts tells the operator to use) bounds cbZEC at 3,600 s, or is refused", async () => {
    const env = { ...BASE_ENV, PRICE_MAX_AGE_S_CBZEC: "3600" };
    let result: Awaited<ReturnType<typeof policiesFor>>;
    try {
      result = await policiesFor(env);
    } catch (e) {
      // A loud refusal of a key that matches no wired feed is also a safe outcome.
      assert.match((e as Error).message, /PRICE_MAX_AGE_S_CBZEC/, "refused, and by name");
      return;
    }
    const { config, cbzec } = result;
    assert.ok(cbzec, "cbZEC row present");
    assert.equal(
      cbzec.source,
      "override",
      `operator's override dropped with no warning (startup log row only shows source floor): stored under key(s) ${JSON.stringify(Object.keys(config.priceMaxAgeOverridesS))}, ` +
        `cbZEC policy source is "${cbzec.source}" — the keeper never applied the bound the operator set`
    );
    assert.equal(
      cbzec.maxAgeS,
      3600,
      `operator asked for 3,600 s on ZEC/USD; the keeper still trusts a round up to ${cbzec.maxAgeS} s old (~25 h)`
    );
  });
});
