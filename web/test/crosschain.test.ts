/**
 * Signature reduction 3 (FLOWS.md §9, 2026-11-23): the loop's Base arrival is ONE owner transaction — deliver
 * Circle's message as a plain call, record the Solana recipient on the first loop, open the pool position with
 * callback rights — instead of a delivery, a recipient and an open each signed alone. The contracts side is proven
 * by contracts/test/LoopArrivalBatch.t.sol; this pins the web encoding against the generated ABI.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeFunctionData, parseAbi, type Hex } from "viem";
import { CCTP_V2_BASE } from "@zyo/shared";
import { ACCOUNT_ABI, FACTORY_ABI, ROUTER_ABI } from "../lib/abi/oilskin";
import { DEMO_DEPLOYMENT, type Deployment } from "../lib/plan";
import { encodeLoopArrival, type LoopArrivalInput } from "../lib/crosschain";

const LIVE: Deployment = { ...DEMO_DEPLOYMENT, demo: false };
const ACCOUNT = "0x2222222222222222222222222222222222222222" as const;
const ATA = ("0x" + "22".repeat(32)) as Hex;
const MSG = ("0x" + "ab".repeat(248)) as Hex;
const ATT = ("0x" + "cd".repeat(65)) as Hex;
const TRANSMITTER_ABI = parseAbi(["function receiveMessage(bytes message, bytes attestation) returns (bool)"]);

const base: LoopArrivalInput = {
  deployment: LIVE,
  account: ACCOUNT,
  accountDeployed: true,
  deliver: true,
  message: MSG,
  attestation: ATT,
  solanaRecipient: ATA,
  lpOnly: { usdcAmount: 9_999_000_000n, poolId: ("0x" + "0e".repeat(32)) as Hex, rangeWidthBps: 1500, rebalanceDelay: 43_200n, autoCompound: true, band: { minSqrtPriceX96: 1n, maxSqrtPriceX96: 2n ** 100n }, deadline: 1_800_000_000n },
};

type Call = { target: string; value: bigint; data: Hex; callback: boolean };

test("first loop, account deployed: ONE execBatch — deliver (plain) → record recipient (plain) → openLpOnly (callback)", () => {
  const w = encodeLoopArrival(base);
  assert.equal(w.address, ACCOUNT);
  const d = decodeFunctionData({ abi: ACCOUNT_ABI, data: w.data });
  assert.equal(d.functionName, "execBatch");
  const calls = d.args[0] as readonly Call[];
  assert.equal(calls.length, 3);
  assert.equal(calls[0].target.toLowerCase(), CCTP_V2_BASE.messageTransmitterV2.toLowerCase());
  assert.equal(calls[0].callback, false, "the transmitter gets no rights over the account");
  const rm = decodeFunctionData({ abi: TRANSMITTER_ABI, data: calls[0].data });
  assert.deepEqual(rm.args, [MSG, ATT]);
  assert.equal(calls[1].target, LIVE.router);
  assert.equal(calls[1].callback, false);
  assert.deepEqual(decodeFunctionData({ abi: ROUTER_ABI, data: calls[1].data }).args, [ATA]);
  assert.equal(calls[2].target, LIVE.router);
  assert.equal(calls[2].callback, true, "only the router acts back on the account");
  const open = decodeFunctionData({ abi: ROUTER_ABI, data: calls[2].data });
  assert.equal(open.functionName, "openLpOnly");
  assert.equal((open.args[0] as { usdcAmount: bigint }).usdcAmount, 9_999_000_000n);
});

test("a later loop (recipient already recorded): deliver + open, two calls, still one transaction", () => {
  const calls = decodeFunctionData({ abi: ACCOUNT_ABI, data: encodeLoopArrival({ ...base, solanaRecipient: null }).data }).args[0] as readonly Call[];
  assert.equal(calls.length, 2);
  assert.equal(decodeFunctionData({ abi: ROUTER_ABI, data: calls[1].data }).functionName, "openLpOnly");
});

test("a first-time user: the same calls through factory.createAccountAndExec — deploy, deliver, record, open, one signature", () => {
  const w = encodeLoopArrival({ ...base, accountDeployed: false });
  assert.equal(w.address, LIVE.factory);
  const d = decodeFunctionData({ abi: FACTORY_ABI, data: w.data });
  assert.equal(d.functionName, "createAccountAndExec");
  assert.equal((d.args[0] as readonly Call[]).length, 3);
});

test("refusals: no live deployment, a recipient that is not 32 bytes, no USDC, no attestation", () => {
  assert.throws(() => encodeLoopArrival({ ...base, deployment: DEMO_DEPLOYMENT }), /deployment/);
  assert.throws(() => encodeLoopArrival({ ...base, solanaRecipient: "0x1234" as Hex }), /32 bytes/);
  assert.throws(() => encodeLoopArrival({ ...base, lpOnly: { ...base.lpOnly, usdcAmount: 0n } }), /USDC/);
  assert.throws(() => encodeLoopArrival({ ...base, attestation: "0x" }), /attestation/);
});

test("already delivered by someone else (a relayer, another tab): the batch leaves the delivery out — record + open still one transaction", () => {
  const calls = decodeFunctionData({ abi: ACCOUNT_ABI, data: encodeLoopArrival({ ...base, deliver: false, message: "0x", attestation: "0x" }).data }).args[0] as readonly Call[];
  assert.equal(calls.length, 2);
  assert.ok(calls.every((c) => c.target === LIVE.router), "no transmitter call");
  assert.equal(decodeFunctionData({ abi: ROUTER_ABI, data: calls[1].data }).functionName, "openLpOnly");
});

test("off Base mainnet the transmitter must be named: the mainnet address has no code on Base Sepolia, where a call to it delivers nothing and succeeds", async () => {
  // This build is Base mainnet (8453), so the pinned address is used; an explicit one always wins.
  const other = "0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275" as const;
  const calls = decodeFunctionData({ abi: ACCOUNT_ABI, data: encodeLoopArrival({ ...base, messageTransmitter: other }).data }).args[0] as readonly Call[];
  assert.equal(calls[0].target.toLowerCase(), other.toLowerCase());
  const src = (await import("node:fs")).readFileSync(new URL("../lib/crosschain.ts", import.meta.url), "utf8");
  assert.match(src, /CHAIN_ID !== 8453\) throw/);
});

// ---- The perps leg's way home on Base (FLOWS.md §9 row 5) ----
import { encodePerpHomeArrival } from "../lib/crosschain";
import { ERC20_ABI } from "../lib/abi/aave";
import { BASE_TOKENS } from "@zyo/shared";

const WALLET = "0x1111111111111111111111111111111111111111" as const;
const home = { deployment: LIVE, account: ACCOUNT, deliver: true, message: MSG, attestation: ATT, toWallet: { wallet: WALLET, amount: 2_500_000_000n } };

test("perps way home: ONE execBatch — deliver (plain) → USDC.transfer to the wallet (plain); nothing has callback rights", () => {
  const calls = decodeFunctionData({ abi: ACCOUNT_ABI, data: encodePerpHomeArrival(home).data }).args[0] as readonly Call[];
  assert.equal(calls.length, 2);
  assert.equal(calls[0].target.toLowerCase(), CCTP_V2_BASE.messageTransmitterV2.toLowerCase());
  assert.ok(calls.every((c) => c.callback === false));
  assert.equal(calls[1].target.toLowerCase(), BASE_TOKENS.USDC.address.toLowerCase());
  assert.deepEqual(decodeFunctionData({ abi: ERC20_ABI, data: calls[1].data }).args, [WALLET, 2_500_000_000n]);
});

test("perps way home: already delivered → transfer only; keep in the account → delivery only; neither → refused", () => {
  assert.equal((decodeFunctionData({ abi: ACCOUNT_ABI, data: encodePerpHomeArrival({ ...home, deliver: false }).data }).args[0] as readonly Call[]).length, 1);
  assert.equal((decodeFunctionData({ abi: ACCOUNT_ABI, data: encodePerpHomeArrival({ ...home, toWallet: null }).data }).args[0] as readonly Call[]).length, 1);
  assert.throws(() => encodePerpHomeArrival({ ...home, deliver: false, toWallet: null }), /nothing to do/);
});
