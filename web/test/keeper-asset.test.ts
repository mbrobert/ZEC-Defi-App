/**
 * Next up 44 (RT-20261124-7): the dashboard's "Keep the keeper on {asset}" — the owner reads every lending contract a
 * keeper's unwind would run for that collateral before allowing it again; the router binds the keeper to that list.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { decodeFunctionData, type Address, type Hex } from "viem";
import { BASE_TOKENS, CHAIN_ID } from "@zyo/shared";
import { ACCOUNT_ABI, ROUTER_ABI } from "../lib/abi/oilskin";
import { runKeeperAsset, type RunContext, type StepEvent } from "../lib/execute";
import { buildKeeperAssetPlan, encodeKeeperAssetWrite, DEMO_DEPLOYMENT, type Deployment, type WriteSpec } from "../lib/plan";
import { readExitVenues, type ReadClient } from "../lib/reads";
import { bannedWordsIn } from "../lib/copy";

const ACCOUNT = "0x2222222222222222222222222222222222222222" as Address;
const REGISTRY = "0x5555555555555555555555555555555555555555" as Address;
const ROUTER = "0x7777777777777777777777777777777777777777" as Address;
const A = "0x00000000000000000000000000000000000a4e01" as Address;
const B = "0x00000000000000000000000000000000000b0b02" as Address;
const CBBTC = BASE_TOKENS.cbBTC.address as Address;
const LIVE: Deployment = { ...DEMO_DEPLOYMENT, demo: false, router: ROUTER, registry: REGISTRY };

const registry = (cur: () => string, prev: () => string[]): ReadClient =>
  ({
    async readContract(c: { functionName: string }) {
      if (c.functionName === "venueOf") return cur();
      if (c.functionName === "previousVenues") return prev();
      throw new Error(`unexpected ${c.functionName}`);
    },
    async multicall() {
      throw new Error("unused");
    },
    async getCode() {
      return "0x";
    },
  }) as never;

function ctx(read: ReadClient) {
  const writes: WriteSpec[] = [];
  const c: RunContext = {
    wallet: { chainId: CHAIN_ID, writeContract: async (s: WriteSpec) => (writes.push(s), ("0x" + "11".repeat(32)) as Hex), signTypedData: async () => "0x" as Hex, waitForReceipt: async () => ({ status: "success" }) },
    read,
    gas: { estimateGas: async () => 100_000n, getGasPrice: async () => 10_000_000n, getBalance: async () => 10n ** 16n },
    owner: "0x1111111111111111111111111111111111111111",
    ethPriceUsd: 2_500,
    nowSeconds: () => 1_800_000_000,
  } as never;
  return { c, writes };
}

test("readExitVenues: the current contract first, then each previous one, deduplicated; an unanswered registry throws", async () => {
  assert.deepEqual(await readExitVenues(registry(() => A, () => [B, A, B]), REGISTRY, CBBTC), [A, B]);
  await assert.rejects(readExitVenues(registry(() => { throw new Error("429"); }, () => []), REGISTRY, CBBTC));
});

test("the plan lists every contract the keeper would run, before the button", () => {
  const [call] = buildKeeperAssetPlan({ account: ACCOUNT, deployment: LIVE, symbol: "cbBTC", asset: CBBTC, venues: [A, B] });
  assert.equal(call!.kind, "keeper-asset");
  const values = call!.args.map((a) => a.value);
  assert.ok(values.includes(A) && values.includes(B));
  assert.match(call!.plain, /only the 2 lending contracts listed below/);
  assert.deepEqual(bannedWordsIn(call!.plain + call!.title), []);
});

test("the write is account.exec(router, 0, setKeeperAsset(asset, true))", () => {
  const w = encodeKeeperAssetWrite(ACCOUNT, ROUTER, CBBTC);
  const outer = decodeFunctionData({ abi: ACCOUNT_ABI, data: w.data });
  assert.equal(outer.functionName, "exec");
  const [target, value, data] = outer.args as [Address, bigint, Hex];
  assert.equal(target, ROUTER);
  assert.equal(value, 0n);
  const inner = decodeFunctionData({ abi: ROUTER_ABI, data });
  assert.equal(inner.functionName, "setKeeperAsset");
  assert.deepEqual(inner.args, [CBBTC, true]);
});

test("runKeeperAsset signs only when the registry's list is still the one the owner read", async () => {
  const events: StepEvent[] = [];
  const same = ctx(registry(() => A, () => [B]));
  assert.ok(await runKeeperAsset(same.c, { account: ACCOUNT, router: ROUTER, registry: REGISTRY, asset: CBBTC, shown: [A, B] }, (e) => events.push(e)));
  assert.equal(same.writes.length, 1);

  const changed = ctx(registry(() => A, () => [B, "0x000000000000000000000000000000000000dead"]));
  const ev2: StepEvent[] = [];
  assert.equal(await runKeeperAsset(changed.c, { account: ACCOUNT, router: ROUTER, registry: REGISTRY, asset: CBBTC, shown: [A, B] }, (e) => ev2.push(e)), null);
  assert.equal(changed.writes.length, 0);
  assert.match((ev2.find((e) => e.type === "blocked") as { reason: string }).reason, /changed since you read them/);

  const unread = ctx(registry(() => { throw new Error("429"); }, () => []));
  assert.equal(await runKeeperAsset(unread.c, { account: ACCOUNT, router: ROUTER, registry: REGISTRY, asset: CBBTC, shown: [A, B] }, () => {}), null);
  assert.equal(unread.writes.length, 0);
});

test("the pending-change banner no longer says revoking or closing after the date protects; it says the keeper stops until allowed", () => {
  const DASH = readFileSync(join(__dirname, "..", "app", "dashboard", "page.tsx"), "utf8");
  const banner = DASH.slice(DASH.indexOf('data-testid="pending-venue"'), DASH.indexOf("</div>", DASH.indexOf('data-testid="pending-venue"')));
  assert.doesNotMatch(banner, /revoke your keeper permission/);
  assert.match(banner, /close the position before then/);
  assert.match(banner, /the keeper stops acting on that collateral until you allow it again/);
  assert.deepEqual(bannedWordsIn(banner), []);
  assert.match(DASH, /data-testid=\{`keeper-asset-\$\{sym\}`\}/);
});
