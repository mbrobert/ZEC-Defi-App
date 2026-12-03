/**
 * RT-20261126-27 — a cross-chain burn that closes LP in two pools sends two CCTP messages in one Base
 * transaction, and the keeper can never confirm, attest or deliver either one.
 *
 * Attacker: none is needed (any linked account whose Base LP sits in two pools hits it on an emergency burn);
 * an outsider can force the second pool by minting a dust position to the victim's account.
 *
 * planBurn emits one closeLpAndBurn (burnAmount = max) per pool in one execAsKeeper, so the receipt holds one
 * BurnedToSolana / DepositForBurn / MessageSent per pool. summarizeBurns sums the burns but keeps only the
 * LAST MessageSent, so confirmBurn finds message.amount !== burned and returns a non-permanent FAILED, forever.
 *
 * Passing = the attack fails: every USDC unit burned in the transaction is carried by a deliverable,
 * confirmed bridge record (or planBurn never puts two CCTP messages in one transaction).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createWalletClient, getAddress, parseEventLogs, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { HF_LADDER, decodeCctpBurnMessageV2 } from "@zyo/shared";
import { GRANT_SELECTORS, cctpTransmitterAbi } from "../src/abi/oilskin.js";
import { KeeperDispatcher } from "../src/dispatch/keeperDispatcher.js";
import { Logger, memorySink } from "../src/log.js";
import { AaveReader, aaveAddressesFromShared, reserveSpecsFromShared } from "../src/services/chain.js";
import type { DispatchRecord } from "../src/store/keeperStore.js";
import type { Address } from "../src/types/evm.js";
import { ACCOUNT_A, CBBTC, FACTORY, USDC, newMockChain } from "./fixtures.js";
import { MockOilskin } from "./mockOilskin.js";

const ROUTER = getAddress("0x2000000000000000000000000000000000000001") as Address;
const LP_VENUE = getAddress("0x2000000000000000000000000000000000000002") as Address;
const KEY = ("0x" + "42".repeat(32)) as Hex;
const KEEPER = privateKeyToAccount(KEY).address;
const POOL_A = ("0x" + "aa".repeat(32)) as Hex;
const POOL_B = ("0x" + "bb".repeat(32)) as Hex;
const SQRT_P = 5_000_000_000_000_000_000_000_000_000n;
const RECIPIENT = ("0x" + "22".repeat(32)) as Hex;
const CFG = { deadlineMs: 500, bandToleranceBps: 100, bandMaxToleranceBps: 500, txDeadlineS: 120, priceMaxAgeS: 3 * 3600, oracleDeviationBps: 300, hfToleranceBps: 100, swapMaxSlippageBps: 100, maxValueProbes: 24, grantExpiryWarnS: 7 * 86_400 };

function record(action: string, over: Partial<DispatchRecord> = {}): DispatchRecord {
  const now = "2026-09-13T04:00:00.000Z";
  return { key: `${ACCOUNT_A.toLowerCase()}:1:1:${action}`, account: ACCOUNT_A.toLowerCase() as Address, episode: 1, seq: 1, action, rung: action === "burn-emergency" ? "emergency" : "derisk", hf: 1.1, status: "PENDING", attempts: 0, createdAt: now, updatedAt: now, ...over };
}

async function rig() {
  const chain = newMockChain();
  const oil = new MockOilskin(chain, { router: ROUTER, lpVenue: LP_VENUE });
  oil.install([ACCOUNT_A]);
  oil.poolPrices.set(POOL_A, SQRT_P);
  oil.poolPrices.set(POOL_B, SQRT_P * 2n);
  const client = chain.publicClient();
  const wallet = createWalletClient({ account: privateKeyToAccount(KEY), chain: base, transport: chain.transport() });
  const reader = new AaveReader(client, aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 500 });
  const sink = memorySink();
  const notifier = { failures: 0, channels: ["test"], hasPersonChannel: true, deliver: async () => ({ personReached: true }) };
  const dispatcher = new KeeperDispatcher({ client, wallet, keeper: KEEPER, router: ROUTER, lpVenue: LP_VENUE, usdc: USDC, factory: FACTORY, reader, ladder: HF_LADDER, log: new Logger(sink.sink, "debug"), config: CFG, now: () => new Date(Number(chain.nowS) * 1000), notifier });
  const grantBurn = () => oil.grant(KEEPER, ROUTER, GRANT_SELECTORS["StrategyRouter.closeLpAndBurn"], {});
  const intent = (action: string, usdcNeeded: bigint | null) => ({ record: record(action), usdcNeeded, expectedRecipient: RECIPIENT, collateralAssetForProbe: CBBTC, maxFeeBps: 2, minFinalityThreshold: 1000 });
  return { chain, oil, dispatcher, grantBurn, intent };
}

/** Every CCTP message the burn transaction actually emitted: what Circle will attest and someone must deliver. */
function messagesIn(r: Awaited<ReturnType<typeof rig>>, tx: Hex) {
  const rc = r.chain.receipts.get(tx.toLowerCase())!;
  const sent = parseEventLogs({ abi: cctpTransmitterAbi, logs: (rc.logs ?? []) as never, eventName: "MessageSent" }) as unknown as { args: { message: Hex } }[];
  return sent.map((s) => decodeCctpBurnMessageV2(Uint8Array.from(Buffer.from(s.args.message.slice(2), "hex"))));
}

async function burnAndConfirm(r: Awaited<ReturnType<typeof rig>>) {
  r.oil.defaultCloseYield = { usdc: 2_000_000_000n, other: 0n };
  r.oil.solanaRecipients.set(ACCOUNT_A.toLowerCase(), RECIPIENT);
  r.grantBurn();
  const res = await r.dispatcher.dispatchBurn(r.intent("burn-emergency", 3_000_000_000n));
  assert.equal(res.status, "SENT", JSON.stringify(res));
  const tx = (res as { txHash: Hex }).txHash;
  const msgs = messagesIn(r, tx);
  const burnedInTx = msgs.reduce((a, m) => a + m.body.amount, 0n);
  const c = await r.dispatcher.confirmBurn(record("burn-emergency", { status: "SENT", txHash: tx }));
  return { res, tx, msgs, burnedInTx, c };
}

describe("RT-20261126-27: two pools in one cross-chain burn", () => {
  it("control: one pool, one message — the burn is CONFIRMED and the record carries every unit burned", async () => {
    const r = await rig();
    r.oil.setPositions(ACCOUNT_A, [{ id: 1n, poolId: POOL_A }, { id: 2n, poolId: POOL_A }]);
    const { msgs, burnedInTx, c } = await burnAndConfirm(r);
    assert.equal(msgs.length, 1);
    assert.equal(burnedInTx, 4_000_000_000n);
    assert.equal(c.status, "CONFIRMED", JSON.stringify(c));
    assert.equal(BigInt((c as { bridge: { amountUsdc: string } }).bridge.amountUsdc), burnedInTx);
  });

  it("two pools: every USDC unit the transaction burned is carried by a confirmed, deliverable bridge record", async () => {
    const r = await rig();
    r.oil.setPositions(ACCOUNT_A, [{ id: 1n, poolId: POOL_A }, { id: 2n, poolId: POOL_B }]);
    const { tx, msgs, burnedInTx, c } = await burnAndConfirm(r);
    // What happened on (mock) Base: one tx, one MessageSent per pool, all USDC gone from the account.
    assert.equal(r.oil.usdcBalances.get(ACCOUNT_A.toLowerCase()) ?? 0n, 0n, "harness: the account's USDC was burned");
    assert.ok(burnedInTx > 0n, "harness: the receipt carries burns");

    // SAFE: the keeper confirms the burn and tracks every unit it burned (either one message per tx, or every leg recorded).
    assert.equal(
      c.status,
      "CONFIRMED",
      `the burn of ${burnedInTx} USDC in ${msgs.length} CCTP messages (${msgs.map((m) => m.body.amount).join(" + ")}) can never be confirmed: ${JSON.stringify(c)} — the crossing sticks at burn-sent, never attested or delivered`
    );
    const amount = BigInt((c as { bridge: { amountUsdc: string } }).bridge.amountUsdc);
    assert.equal(amount, burnedInTx, `the bridge record carries ${amount} of the ${burnedInTx} USDC burned — the rest is stranded in an untracked message`);

    // And a retry does not rescue it: the same receipt is judged the same way, never permanent, never advancing.
    const again = await r.dispatcher.confirmBurn(record("burn-emergency", { status: "SENT", txHash: tx }));
    assert.equal(again.status, "CONFIRMED", "re-confirming the same burn still fails — the monitor re-confirms it every tick forever");
  });
});
