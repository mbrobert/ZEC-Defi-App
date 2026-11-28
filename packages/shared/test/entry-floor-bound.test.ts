import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ENTRY_HF_FLOOR, MIN_LADDER_ENTRY_HF } from "../dist/index.js";

/**
 * Next up 21 (RT-20261126-13): the registry refuses an entry floor under the lowest entry HF the keeper can derive a
 * ladder for. The contract carries that number itself (`MIN_ENTRY_HF_FLOOR_WAD`); this pins it to shared, so a
 * change on either side fails a suite instead of drifting.
 */
test("the registry's lowest settable entry floor is shared's MIN_LADDER_ENTRY_HF, and the pinned floor sits above it", () => {
  const sol = readFileSync(new URL("../../../contracts/src/registry/CollateralRegistry.sol", import.meta.url), "utf8");
  const m = sol.match(/uint256 internal constant MIN_ENTRY_HF_FLOOR_WAD = (\d+(?:\.\d+)?)e18;/);
  assert.ok(m, "CollateralRegistry.sol declares MIN_ENTRY_HF_FLOOR_WAD");
  assert.equal(Number(m![1]), MIN_LADDER_ENTRY_HF);
  assert.match(sol, /if \(wad < MIN_ENTRY_HF_FLOOR_WAD \|\| wad > 10 \* WAD\) revert InvalidHfFloor\(wad\);/, "the setter uses it");
  assert.ok(ENTRY_HF_FLOOR >= MIN_LADDER_ENTRY_HF, "the pinned 1.25 floor is settable");
});
