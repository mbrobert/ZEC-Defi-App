/**
 * RT-20261128-15 (triage bypass d4d8188): near MAX_TICK the band's own arithmetic throws ("band exceeds uint160")
 * before the quote was looked at, so a pool the router can neither band nor quote at was a COUNTED refusal and a rung
 * other than the last resort was abandoned at the attempt cap. Both planners now check the quote first and hold a band
 * past uint160 the same way: a held refusal (the dispatcher's `quoteHold`, a wait told at once). Any other band or
 * quote failure is still counted.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { getAddress, type Hex } from "viem";
import { BandUnpriceableError, bandFor, planAction, planBurn, type PlannedPosition, type PoolInfo } from "../src/dispatch/policy.js";
import { NO_SWAP } from "../src/dispatch/quote.js";
import type { Address } from "../src/types/evm.js";
import { ACCOUNT_A, CBBTC } from "./fixtures.js";

const ROUTER = getAddress("0x2000000000000000000000000000000000000001") as Address;
const POOL = ("0x" + "aa".repeat(32)) as Hex;
const MAX_SQRT_RATIO = 1461446703485210103287273052203988822378723970342n;
const POSITIONS: PlannedPosition[] = [{ id: 1n, poolId: POOL, valueUsdc: 5_000_000_000n }];

function unwind(info: PoolInfo) {
  return planAction({ account: ACCOUNT_A, action: "derisk", collateralAsset: CBBTC as Address, router: ROUTER, positions: POSITIONS, pools: new Map([[POOL, info]]), idleUsdc: 0n, usdcNeeded: 1_000_000_000n, bandToleranceBps: 100, nowS: 1_800_000_000n, txDeadlineS: 120 });
}
function burn(info: PoolInfo) {
  return planBurn({ account: ACCOUNT_A, action: "burn-derisk", router: ROUTER, positions: POSITIONS, pools: new Map([[POOL, info]]), idleUsdc: 0n, usdcNeeded: 1_000_000_000n, maxFeeBps: 2, minFinalityThreshold: 1000, bandToleranceBps: 100, nowS: 1_800_000_000n, txDeadlineS: 120 });
}
const show = (p: unknown) => JSON.stringify(p, (_k, v) => (typeof v === "bigint" ? v.toString() : v));

describe("RT-20261128-15: a pool priced at MAX_SQRT_RATIO - 1 is a held refusal on both paths", () => {
  it("the band at that price is past uint160, by its own error class", () => {
    assert.throws(() => bandFor(MAX_SQRT_RATIO - 1n, 100), BandUnpriceableError);
  });

  for (const [name, plan] of [["unwind", unwind], ["burn", burn]] as const) {
    it(`${name}: the quote the router refuses is held, though the band throws too (quote checked first)`, () => {
      const p = plan({ sqrtPriceX96: MAX_SQRT_RATIO - 1n, swap: NO_SWAP, needsSwap: true, quoteHeld: "the router would refuse this quote as off its own spot" });
      assert.equal(p.kind === "REFUSE" && p.held, true, show(p));
      assert.match(p.kind === "REFUSE" ? p.reason : "", /cannot accept any keeper quote/);
    });

    it(`${name}: a USDC-only pool there (no quote needed) is held by the band`, () => {
      const p = plan({ sqrtPriceX96: MAX_SQRT_RATIO - 1n, swap: NO_SWAP, needsSwap: false });
      assert.equal(p.kind === "REFUSE" && p.held, true, show(p));
      assert.match(p.kind === "REFUSE" ? p.reason : "", /band exceeds uint160/);
    });

    it(`${name}: any other missing quote is still counted, not held`, () => {
      const p = plan({ sqrtPriceX96: MAX_SQRT_RATIO - 1n, swap: NO_SWAP, needsSwap: true });
      assert.equal(p.kind, "REFUSE");
      assert.notEqual(p.kind === "REFUSE" && p.held, true, show(p));
    });

    it(`${name}: an ordinary price still plans`, () => {
      const p = plan({ sqrtPriceX96: 5_000_000_000_000_000_000_000_000_000n, swap: NO_SWAP, needsSwap: false });
      assert.equal(p.kind, "CALLS", show(p));
    });
  }
});
