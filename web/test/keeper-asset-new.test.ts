/**
 * Next up 151 (review of 78b822f, Low): the dashboard's re-allow marks which lending contracts arrived since the owner
 * last allowed the keeper. The router records keccak256(abi.encode(list)) per account and asset (`keeperVenuesHash`,
 * no getter); the page reads that word and finds which ordering of today's list it is. Anything it cannot read or match
 * is "unknown" — never "none new".
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { encodeAbiParameters, keccak256, type Address, type Hex } from "viem";
import { BASE_TOKENS } from "@zyo/shared";
import { buildKeeperAssetPlan, DEMO_DEPLOYMENT, type Deployment } from "../lib/plan";
import { KEEPER_VENUES_HASH_SLOT, readKeeperListSince, type KeeperListSince, type ReadClient } from "../lib/reads";
import { bannedWordsIn } from "../lib/copy";
import { ROUTER_ABI } from "../lib/abi/oilskin";

const ACCOUNT = "0x2222222222222222222222222222222222222222" as Address;
const ROUTER = "0x7777777777777777777777777777777777777777" as Address;
const A = "0x00000000000000000000000000000000000a4e01" as Address;
const B = "0x00000000000000000000000000000000000b0b02" as Address;
const C = "0x00000000000000000000000000000000000c0c03" as Address;
const CBBTC = BASE_TOKENS.cbBTC.address as Address;
const LIVE: Deployment = { ...DEMO_DEPLOYMENT, demo: false, router: ROUTER };
const ZERO_WORD = `0x${"0".repeat(64)}` as Hex;

const hashOf = (list: Address[]) => keccak256(encodeAbiParameters([{ type: "address[]" }], [list]));
const slotOf = (account: Address, asset: Address) =>
  keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [asset, keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [account, KEEPER_VENUES_HASH_SLOT]))]));

function router(word: () => Hex | undefined, allowed: () => unknown, seen: { slot?: Hex; address?: Address } = {}): ReadClient {
  return {
    async readContract(c: { functionName: string; args?: readonly unknown[] }) {
      if (c.functionName === "keeperAssetAllowed") return allowed();
      throw new Error(`unexpected ${c.functionName}`);
    },
    async multicall() {
      throw new Error("unused");
    },
    async getCode() {
      return "0x";
    },
    async getStorageAt(a: { address: Address; slot: Hex }) {
      seen.slot = a.slot;
      seen.address = a.address;
      return word();
    },
  } as never;
}
const read = (c: ReadClient, venues: Address[]) => readKeeperListSince(c, { router: ROUTER, account: ACCOUNT, asset: CBBTC, venues });

test("151: a contract added by a venue change is marked new; the one allowed before is not", async () => {
  const seen: { slot?: Hex; address?: Address } = {};
  assert.deepEqual(await read(router(() => hashOf([A]), () => true, seen), [B, A]), { kind: "known", fresh: [B] });
  assert.equal(seen.address, ROUTER);
  assert.equal(seen.slot, slotOf(ACCOUNT, CBBTC), "the word read is router.keeperVenuesHash[account][asset]");
});

test("151: the same contracts in another order are none new (a swap and back); a list allowed in full is none new", async () => {
  assert.deepEqual(await read(router(() => hashOf([B, A]), () => true), [A, B]), { kind: "known", fresh: [] });
  assert.deepEqual(await read(router(() => hashOf([C, A, B]), () => true), [A, B, C]), { kind: "known", fresh: [] });
  assert.deepEqual(await read(router(() => hashOf([B]), () => true), [A, C, B]), { kind: "known", fresh: [A, C] });
});

test("151: nothing recorded and not allowed is 'never' — every contract is new to the keeper", async () => {
  assert.deepEqual(await read(router(() => ZERO_WORD, () => false), [A]), { kind: "never" });
});

test("151: fail soft — an unanswered router, a missing reader, a flag that disagrees or an unmatched list is unknown, never none new", async () => {
  const unknown = async (c: ReadClient, venues: Address[] = [B, A]) => {
    const r = await read(c, venues);
    assert.equal(r.kind, "unknown", JSON.stringify(r));
  };
  await unknown(router(() => { throw new Error("429 over rate limit"); }, () => true));
  await unknown(router(() => hashOf([A]), () => { throw new Error("429"); }));
  await unknown(router(() => undefined, () => true));
  await unknown(router(() => "0x" as Hex, () => true));
  // The flag and the record are written together: a disagreement is a layout this read does not know.
  await unknown(router(() => ZERO_WORD, () => true));
  await unknown(router(() => hashOf([A]), () => false));
  // The allowed list held a contract no longer on today's list (a removed previous venue).
  await unknown(router(() => hashOf([C, A]), () => true));
  // A client without getStorageAt.
  const { getStorageAt: _, ...noStorage } = router(() => hashOf([A]), () => true) as ReadClient & { getStorageAt?: unknown };
  await unknown(noStorage as ReadClient);
});

test("151: the plan marks the new contract by name and in the plain sentence; unknown says so and never 'none'", () => {
  const plan = (since?: KeeperListSince) => buildKeeperAssetPlan({ account: ACCOUNT, deployment: LIVE, symbol: "cbBTC", asset: CBBTC, venues: [B, A], since })[0]!;
  const known = plan({ kind: "known", fresh: [B] });
  assert.match(known.args[1]!.value, /new since the keeper was last allowed/);
  assert.doesNotMatch(known.args[2]!.value, /new since/);
  // Full addresses: Simple mode shows no args rows, and a short form (16 bits each end) can be ground with CREATE2.
  assert.ok(known.plain.includes(`New since the keeper was last allowed: ${B}.`), known.plain);
  assert.ok(known.plain.includes(`${B}, ${A}`), "every contract the keeper would run is named in the plain sentence");

  assert.match(plan({ kind: "known", fresh: [] }).plain, /None of them is new since the keeper was last allowed\./);
  assert.match(plan({ kind: "never" }).plain, /The keeper is not allowed on cbBTC now, so read every contract listed\./);
  // A zero record cannot tell never-allowed from revoked (review of 151): no claim about which contract is new.
  assert.doesNotMatch(plan({ kind: "never" }).plain, /new to it|is new/);

  const unk = plan({ kind: "unknown", reason: "the router did not answer" });
  assert.match(unk.plain, /could not be checked \(the router did not answer\), so read every one\./);
  assert.doesNotMatch(unk.plain, /None of them/);
  assert.ok(unk.args.every((a) => !/new since/.test(a.value)));

  // /new passes no `since`: the plan reads as before.
  assert.doesNotMatch(plan().plain, /since the keeper was last allowed/);
  for (const p of [known, unk, plan({ kind: "never" }), plan({ kind: "known", fresh: [] })]) assert.deepEqual(bannedWordsIn(p.plain), []);
});

test("151: the slot the web reads is the one the Foundry test pins, and the dashboard passes the marking to the plan", () => {
  const sol = readFileSync(join(__dirname, "..", "..", "contracts", "test", "audit-regressions", "KeeperVenuesHashSlot.t.sol"), "utf8");
  const m = sol.match(/uint256 constant KEEPER_VENUES_HASH_SLOT = (\d+);/);
  assert.ok(m, "the Foundry pin is present");
  assert.equal(BigInt(m![1]!), KEEPER_VENUES_HASH_SLOT);
  const DASH = readFileSync(join(__dirname, "..", "app", "dashboard", "page.tsx"), "utf8");
  assert.match(DASH, /readKeeperListSince\(c\.read, \{ router: deployment\.router, account: view\.accountAddr, asset, venues \}\)/);
  assert.match(DASH, /venues: action\.venues, since: action\.since \}/);
});

test("151: the web ABI carries keeperAssetAllowed — without it every read falls back to unknown and no test notices", () => {
  assert.ok(
    (ROUTER_ABI as readonly { type: string; name?: string }[]).some((f) => f.type === "function" && f.name === "keeperAssetAllowed"),
    "keeperAssetAllowed is in the router ABI the page reads with",
  );
});
