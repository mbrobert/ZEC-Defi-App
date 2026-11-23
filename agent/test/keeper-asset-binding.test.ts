import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeErrorResult, encodeErrorResult, getAddress } from "viem";
import { keeperExecAbi } from "../src/dispatch/keeperDispatcher.js";

// AUDIT-2026-11-22, keeper asset binding: the router refuses a keeper's unwind naming a collateral asset the owner
// has not allowed. The keeper must read that refusal by name (it is in the router ABI it simulates and sends with),
// so it is reported as a grant problem for the owner, not an anonymous failure retried until abandoned.
test("the keeper decodes the router's KeeperAssetNotAllowed by name, with its account and asset", () => {
  const account = getAddress("0x2222222222222222222222222222222222222222");
  const asset = getAddress("0x4200000000000000000000000000000000000006");
  const data = encodeErrorResult({ abi: keeperExecAbi, errorName: "KeeperAssetNotAllowed", args: [account, asset] });
  const rv = decodeErrorResult({ abi: keeperExecAbi, data });
  assert.equal(rv.errorName, "KeeperAssetNotAllowed");
  assert.deepEqual(rv.args, [account, asset]);
});
