/**
 * Next up 44 (RT-20261124-7): the dashboard's "Keep the keeper on {asset}" — the owner reads every lending contract a
 * keeper's unwind would run for that collateral before allowing it again; the router binds the keeper to that list.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ContractFunctionRevertedError, decodeFunctionData, encodeErrorResult, type Address, type Hex } from "viem";
import { BASE_TOKENS, CHAIN_ID } from "@zyo/shared";
import { ACCOUNT_ABI, ROUTER_ABI } from "../lib/abi/oilskin";
import { runKeeperAsset, type RunContext, type StepEvent } from "../lib/execute";
import { buildKeeperAssetPlan, encodeKeeperAssetWrite, keeperVenuesHash, DEMO_DEPLOYMENT, type Deployment, type WriteSpec } from "../lib/plan";
import { readExitVenues, readKeeperPaused, readPendingListChange, type ReadClient } from "../lib/reads";
import { bannedWordsIn } from "../lib/copy";

const ACCOUNT = "0x2222222222222222222222222222222222222222" as Address;
const REGISTRY = "0x5555555555555555555555555555555555555555" as Address;
const ROUTER = "0x7777777777777777777777777777777777777777" as Address;
const A = "0x00000000000000000000000000000000000a4e01" as Address;
const B = "0x00000000000000000000000000000000000b0b02" as Address;
const CBBTC = BASE_TOKENS.cbBTC.address as Address;
const LIVE: Deployment = { ...DEMO_DEPLOYMENT, demo: false, router: ROUTER, registry: REGISTRY };

const ZERO = "0x0000000000000000000000000000000000000000";
const registry = (cur: () => string, prev: () => string[], pending: { venue?: string; removal?: string } = {}): ReadClient =>
  ({
    async readContract(c: { functionName: string }) {
      if (c.functionName === "venueOf") return cur();
      if (c.functionName === "previousVenues") return prev();
      if (c.functionName === "pendingVenue") return { venue: pending.venue ?? ZERO, priceFeed: ZERO, eta: 1_800_100_000 };
      if (c.functionName === "pendingPreviousVenueRemoval") return { venue: pending.removal ?? ZERO, eta: 1_800_100_000 };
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
  // Simple mode shows no args rows: the plain sentence itself names every contract (Next up 151).
  assert.ok(call!.plain.includes(`only these 2 lending contracts: ${A}, ${B}.`), call!.plain);
  assert.deepEqual(bannedWordsIn(call!.plain + call!.title), []);
});

test("Next up 149: the write is account.exec(router, 0, setKeeperAsset(asset, hash of the list shown)); an empty list is refused", () => {
  const w = encodeKeeperAssetWrite(ACCOUNT, ROUTER, CBBTC, [A, B]);
  const outer = decodeFunctionData({ abi: ACCOUNT_ABI, data: w.data });
  assert.equal(outer.functionName, "exec");
  const [target, value, data] = outer.args as [Address, bigint, Hex];
  assert.equal(target, ROUTER);
  assert.equal(value, 0n);
  const inner = decodeFunctionData({ abi: ROUTER_ABI, data });
  assert.equal(inner.functionName, "setKeeperAsset");
  assert.deepEqual(inner.args, [CBBTC, keeperVenuesHash([A, B])]);
  assert.throws(() => encodeKeeperAssetWrite(ACCOUNT, ROUTER, CBBTC, []), /no lending contract/);
});

test("Next up 149: the list hash is the router's keccak256(abi.encode(address[])) — the vector KeeperVenueBinding.t.sol pins; order matters", () => {
  const X = "0x00000000000000000000000000000000000a4e01" as Address;
  const Y = "0x00000000000000000000000000000000000b0b02" as Address;
  assert.equal(keeperVenuesHash([X, Y]), "0xc1e4db94bd566b15fea63e66945afb4dee3c9343bf636f0001f39c8f4c09d6d1");
  assert.notEqual(keeperVenuesHash([Y, X]), keeperVenuesHash([X, Y]));
  assert.equal(keeperVenuesHash([X.toUpperCase().replace("0X", "0x") as Address, Y]), keeperVenuesHash([X, Y]), "case does not change it");
  const sol = readFileSync(join(__dirname, "..", "..", "contracts", "test", "audit-regressions", "KeeperVenueBinding.t.sol"), "utf8");
  assert.match(sol, /KEEPER_LIST_VECTOR = 0xc1e4db94bd566b15fea63e66945afb4dee3c9343bf636f0001f39c8f4c09d6d1;/);
});

test("Next up 149: runKeeperAsset signs the hash of the list the owner was SHOWN, and the plan explains the long number", async () => {
  const same = ctx(registry(() => A, () => [B]));
  assert.ok(await runKeeperAsset(same.c, { account: ACCOUNT, router: ROUTER, registry: REGISTRY, asset: CBBTC, shown: [A, B] }, () => {}));
  const [, , data] = decodeFunctionData({ abi: ACCOUNT_ABI, data: same.writes[0]!.data }).args as [Address, bigint, Hex];
  assert.deepEqual(decodeFunctionData({ abi: ROUTER_ABI, data }).args, [CBBTC, keeperVenuesHash([A, B])]);
  const [call] = buildKeeperAssetPlan({ account: ACCOUNT, deployment: LIVE, symbol: "cbBTC", asset: CBBTC, venues: [A, B] });
  assert.ok(call!.args.some((r) => r.value === keeperVenuesHash([A, B])), "the hash the wallet shows is in the rows");
  assert.match(call!.note ?? "", /fingerprint of exactly the lending contracts listed/);
  assert.match(call!.note ?? "", /refuses it .*if the list changed/);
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
  assert.match(banner, /the keeper stops acting through that collateral until you allow it again/);
  assert.match(banner, /while it is your largest collateral, the keeper does not protect this account at all/);
  assert.match(banner, /A change of price feed only keeps the same lending contract and does not pause the keeper/);
  assert.deepEqual(bannedWordsIn(banner), []);
  assert.match(DASH, /data-testid=\{`keeper-asset-\$\{sym\}`\}/);
});


test("review: a re-allow is refused while a change to the list is pending — a feed-only change is not one", async () => {
  const newVenue = ctx(registry(() => A, () => [B], { venue: "0x000000000000000000000000000000000000beef" }));
  const ev: StepEvent[] = [];
  assert.equal(await runKeeperAsset(newVenue.c, { account: ACCOUNT, router: ROUTER, registry: REGISTRY, asset: CBBTC, shown: [A, B] }, (e) => ev.push(e)), null);
  assert.equal(newVenue.writes.length, 0);
  assert.match((ev.find((e) => e.type === "blocked") as { reason: string }).reason, /announced for/);

  const removal = ctx(registry(() => A, () => [B], { removal: B }));
  assert.equal(await runKeeperAsset(removal.c, { account: ACCOUNT, router: ROUTER, registry: REGISTRY, asset: CBBTC, shown: [A, B] }, () => {}), null);
  assert.equal(removal.writes.length, 0);

  const feedOnly = ctx(registry(() => A, () => [B], { venue: A }));
  assert.ok(await runKeeperAsset(feedOnly.c, { account: ACCOUNT, router: ROUTER, registry: REGISTRY, asset: CBBTC, shown: [A, B] }, () => {}));
  assert.equal(feedOnly.writes.length, 1, "a feed-only change leaves the list as it is");
});

test("review: the allow step states the risk before the button", () => {
  const [call] = buildKeeperAssetPlan({ account: ACCOUNT, deployment: LIVE, symbol: "cbBTC", asset: CBBTC, venues: [A, B] });
  assert.match(call!.plain, /can move your account's other collateral/);
  assert.match(call!.plain, /allow only contracts you recognise/);
});


test("review: readKeeperPaused asks the chain — KeeperAssetNotAllowed is paused, a pass is not, an account-level refusal is unknown", async () => {
  const KEEPER = "0x9999999999999999999999999999999999999999" as Address;
  const ask = (answer: () => unknown) =>
    readKeeperPaused({ readContract: async () => answer(), multicall: async () => [], getCode: async () => "0x" } as never, { account: ACCOUNT, keeper: KEEPER, router: ROUTER, asset: CBBTC, nowS: 1_800_000_000 });
  const revert = (abi: readonly unknown[], errorName: string, args: readonly unknown[]) => {
    const data = (encodeErrorResult as (a: unknown) => Hex)({ abi, errorName, args });
    return () => {
      throw new ContractFunctionRevertedError({ abi: abi as never, data, functionName: "execAsKeeper" });
    };
  };
  assert.equal(await ask(revert(ROUTER_ABI, "KeeperAssetNotAllowed", [ACCOUNT, CBBTC])), true);
  assert.equal(await ask(() => []), false);
  const accountError = (ACCOUNT_ABI as unknown as readonly { type?: string; name?: string; inputs?: { type: string }[] }[]).find((x) => x.type === "error" && (x.inputs ?? []).length === 0)!;
  assert.equal(await ask(revert(ACCOUNT_ABI, accountError.name!, [])), null);
  assert.equal(await ask(() => { throw new Error("HTTP 429"); }), null);
});


test("review of 443edd8: a pending removal of a contract no longer in the previous list cannot take effect and does not block", async () => {
  assert.equal(await readPendingListChange(registry(() => A, () => [B], { removal: "0x000000000000000000000000000000000000dead" }), REGISTRY, CBBTC), null);
  assert.match((await readPendingListChange(registry(() => A, () => [B], { removal: B }), REGISTRY, CBBTC)) ?? "", /removal/);
});

test("review of 8aa8134: a dormant removal of the CURRENT contract does not block a re-allow or an open", async () => {
  // While its contract is current the removal cannot change the list: the registry refuses to accept it, and the only
  // way it becomes acceptable is a venue swap that makes the contract previous again. That swap is itself announced
  // (the pendingVenue branch blocks while it waits), and at its accept the registry restarts the removal's full delay
  // (`_rememberPrevious`, RT-20261124-29), so the previous-venue branch blocks from then on. Blocking here as well
  // would refuse every open and keeper re-allow on the asset with no end and protect nothing. The dashboard still
  // shows it (labelled dormant, no date): reads.test.ts.
  assert.equal(await readPendingListChange(registry(() => A, () => [B], { removal: A }), REGISTRY, CBBTC), null);
  // Once a swap is announced, that swap blocks; once it lands and A is previous, the re-timed removal blocks.
  assert.match((await readPendingListChange(registry(() => A, () => [B], { removal: A, venue: B }), REGISTRY, CBBTC)) ?? "", /change of this collateral's lending contract/);
  assert.match((await readPendingListChange(registry(() => B, () => [A], { removal: A }), REGISTRY, CBBTC)) ?? "", /removal/);
});

test("review of 443edd8: the pause probe's deadline never expires, whatever this computer's clock says", async () => {
  let sent: unknown;
  await readKeeperPaused({ readContract: async (a: { args?: readonly unknown[] }) => ((sent = a.args), []), multicall: async () => [], getCode: async () => "0x" } as never, { account: ACCOUNT, keeper: ACCOUNT, router: ROUTER, asset: CBBTC, nowS: 0 });
  const [[call]] = sent as [[{ data: Hex }]];
  const u = decodeFunctionData({ abi: ROUTER_ABI, data: call.data });
  assert.equal((u.args as unknown as [{ deadline: bigint }])[0].deadline, 2n ** 40n);
});

test("review of 443edd8: /new waits for the list (and resets it on a collateral switch); the dashboard names the largest collateral by value", () => {
  const NEW = readFileSync(join(__dirname, "..", "app", "new", "page.tsx"), "utf8");
  assert.match(NEW, /setKeeperAssetVenues\(undefined\); \/\/ a collateral switch never carries the old list/);
  assert.match(NEW, /!\(s\.mode === "live" && state\.keeperProtection && keeperAssetVenues === undefined\)/);
  assert.match(NEW, /readKeeperPaused\(/);
  const DASH = readFileSync(join(__dirname, "..", "app", "dashboard", "page.tsx"), "utf8");
  assert.match(DASH, /largestCollateral && keeperPaused\[largestCollateral\] === true/);
  assert.doesNotMatch(DASH, /primary && keeperPaused\[primary\.symbol\]/);
  assert.match(DASH, /could not be checked/);
});

test("RT-20261124-29: the dashboard warns of an announced previous-venue removal before positions on it drop out of view", () => {
  const DASH = readFileSync(join(__dirname, "..", "app", "dashboard", "page.tsx"), "utf8");
  const at = DASH.indexOf('data-testid="pending-venue-removal"');
  assert.ok(at > 0, "a removal banner exists");
  const banner = DASH.slice(at, DASH.indexOf("</div>", at));
  assert.match(banner, /pendingChanges\.removals\.map/);
  assert.match(banner, /no longer shown here, counted in your health factor or protected by the keeper/);
  assert.match(banner, /repay and close it before then/);
  // Review of 8aa8134: a dormant removal (its contract is the current one) is labelled and carries no date.
  assert.match(banner, /r\.dormant \?/);
  assert.match(banner, /restarts the full delay/);
  assert.deepEqual(bannedWordsIn(banner), []);
  assert.match(DASH, /data-testid="pending-venue-unread"/, "RT-20261124-28: an unread pending row is said");
});
