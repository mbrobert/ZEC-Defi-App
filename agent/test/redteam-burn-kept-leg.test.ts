/**
 * Red team RT-20261126-30 — the cross-chain rung keeps a leg it could not sell and never says so.
 *
 * Attacker: none needed. A thin pool (the D19 USDC/cbZEC case) or a crash that loads an LP position's
 * value into the cbZEC leg is enough. Since 33c1281 the router's keeper path catches a price refusal in
 * `_toUsdc` and emits `KeeperLegKept(account, token, amount, reason)` instead of reverting, and
 * `closeLpAndBurn` goes through the same `_closeAndSettle`. So a burn rung (burn-derisk / burn-emergency)
 * now burns only the USDC half and leaves most of the position unsold in the Base account.
 *
 * The unwind path tells the owner (`summarizeUnwinds` → `legsKeptNote` / `repaidNothingError`). The burn
 * path does not: `summarizeBurns` never parses `KeeperLegKept`, `confirmBurn`'s CONFIRMED note names only
 * the burned amount, and a zero burn returns the generic "not a burn" FAILED. RISKS §13 says "the owner
 * is told once"; on this path they are not.
 *
 * The receipts are hand-built (router, messenger and transmitter logs encoded as the router emits them)
 * and served by a stub client, because the mock account's `runBurn` models a zero burn as `ZeroAmount`
 * rather than the router's `BurnedToSolana(0)`.
 *
 * Passing = the attack fails (the kept leg is named on both the CONFIRMED note and the zero-burn FAILED).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { encodeAbiParameters, encodeEventTopics, getAddress, toFunctionSelector, type Hex } from "viem";
import { CCTP_DOMAINS, CCTP_V2_BASE, encodeCctpBurnMessageV2, evmAddressToBytes32 } from "@zyo/shared";
import { cctpMessengerAbi, cctpTransmitterAbi, strategyRouterAbi } from "../src/abi/oilskin.js";
import { KeeperDispatcher, summarizeBurns } from "../src/dispatch/keeperDispatcher.js";
import { Logger, memorySink } from "../src/log.js";
import type { DispatchRecord } from "../src/store/keeperStore.js";
import type { Address } from "../src/types/evm.js";
import { ACCOUNT_A, USDC } from "./fixtures.js";

const ROUTER = getAddress("0x2000000000000000000000000000000000000001") as Address;
const MESSENGER = getAddress(CCTP_V2_BASE.tokenMessengerV2) as Address; // the founder's choice (2026-12-02): summarizeBurns reads Circle's logs only from the pinned contracts
const TRANSMITTER = getAddress(CCTP_V2_BASE.messageTransmitterV2) as Address;
/** Stands in for cbZEC: any non-USDC leg the router's keeper path kept. */
const CBZEC = getAddress("0x" + "c6".repeat(20)) as Address;
const RECIPIENT = ("0x" + "22".repeat(32)) as Hex;
const TX = ("0x" + "ab".repeat(32)) as Hex;
const KEPT = 5n * 10n ** 18n; // most of the position, unsold
const INSUFFICIENT_OUTPUT = toFunctionSelector("InsufficientOutput(uint256,uint256)");

type Log = { address: Address; topics: Hex[]; data: Hex };

function keeperLegKept(account: Address, token: Address, amount: bigint): Log {
  return {
    address: ROUTER,
    topics: encodeEventTopics({ abi: strategyRouterAbi, eventName: "KeeperLegKept", args: { account, token } }) as Hex[],
    data: encodeAbiParameters([{ type: "uint256" }, { type: "bytes4" }], [amount, INSUFFICIENT_OUTPUT]),
  };
}

function burnedToSolana(account: Address, burned: bigint, closed: bigint, usdcFromLp: bigint): Log {
  return {
    address: ROUTER,
    topics: encodeEventTopics({ abi: strategyRouterAbi, eventName: "BurnedToSolana", args: { account, recipient: RECIPIENT } }) as Hex[],
    data: encodeAbiParameters(
      [{ type: "uint256" }, { type: "uint256" }, { type: "uint32" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }],
      [burned, 0n, 1000, closed, 0n, usdcFromLp]
    ),
  };
}

function circleLogs(account: Address, burned: bigint): Log[] {
  const b32 = (h: Hex) => Uint8Array.from(Buffer.from(h.slice(2), "hex"));
  const nonce = new Uint8Array(32);
  nonce[31] = 7;
  const message = encodeCctpBurnMessageV2({
    version: 1,
    sourceDomain: CCTP_DOMAINS.base,
    destinationDomain: CCTP_DOMAINS.solana,
    nonce,
    sender: evmAddressToBytes32(MESSENGER),
    recipient: new Uint8Array(32).fill(0xa6),
    destinationCaller: new Uint8Array(32),
    minFinalityThreshold: 1000,
    finalityThresholdExecuted: 0,
    body: { version: 1, burnToken: evmAddressToBytes32(USDC), mintRecipient: b32(RECIPIENT), amount: burned, messageSender: evmAddressToBytes32(account), maxFee: 0n, feeExecuted: 0n, expirationBlock: 7200n, hookData: new Uint8Array(0) },
  });
  const messageHex = ("0x" + Buffer.from(message).toString("hex")) as Hex;
  return [
    { address: TRANSMITTER, topics: encodeEventTopics({ abi: cctpTransmitterAbi, eventName: "MessageSent" }) as Hex[], data: encodeAbiParameters([{ type: "bytes" }], [messageHex]) },
    {
      address: MESSENGER,
      topics: encodeEventTopics({ abi: cctpMessengerAbi, eventName: "DepositForBurn", args: { burnToken: USDC, depositor: account, minFinalityThreshold: 1000 } }) as Hex[],
      data: encodeAbiParameters(
        [{ type: "uint256" }, { type: "bytes32" }, { type: "uint32" }, { type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }, { type: "bytes" }],
        [burned, RECIPIENT, CCTP_DOMAINS.solana, ("0x" + "a6".repeat(32)) as Hex, ("0x" + "00".repeat(32)) as Hex, 0n, "0x"]
      ),
    },
  ];
}

function record(): DispatchRecord {
  const now = "2026-11-26T04:00:00.000Z";
  return { key: `${ACCOUNT_A.toLowerCase()}:1:1:burn-emergency`, account: ACCOUNT_A.toLowerCase() as Address, episode: 1, seq: 1, action: "burn-emergency", rung: "emergency", hf: 1.1, status: "SENT", attempts: 0, createdAt: now, updatedAt: now, txHash: TX };
}

/** `confirmBurn` reads only the receipt, so a stub client serving these logs is the whole Base side. */
function dispatcherOver(logs: Log[]): KeeperDispatcher {
  const client = { getTransactionReceipt: async () => ({ status: "success", logs }) };
  const sink = memorySink();
  return new KeeperDispatcher({ client, router: ROUTER, usdc: USDC, config: { deadlineMs: 2_000 }, log: new Logger(sink.sink, "debug") } as never);
}

const mentionsKeptLeg = (text: string) => text.toLowerCase().includes(CBZEC.toLowerCase()) && text.includes(KEPT.toString());

describe("RT-20261126-30: a burn rung that kept the cbZEC leg names it", () => {
  it("control: the hand-built receipt is a valid burn (three events agree) and the kept leg is in it", async () => {
    const burned = 1_000_000_000n;
    const logs = [keeperLegKept(ACCOUNT_A, CBZEC, KEPT), ...circleLogs(ACCOUNT_A, burned), burnedToSolana(ACCOUNT_A, burned, 1n, burned)];
    const s = summarizeBurns(logs, ACCOUNT_A, ROUTER);
    assert.equal(s.events, 1);
    assert.equal(s.burned, burned);
    assert.equal(s.cctp?.amount, burned);
    assert.equal(s.message?.amount, burned);
    const c = await dispatcherOver(logs).confirmBurn(record());
    assert.equal(c.status, "CONFIRMED", "the harness must reach the CONFIRMED branch, or the next test proves nothing");
  });

  it("CONFIRMED burn: the note names the cbZEC leg left unsold in the Base account", async () => {
    const burned = 1_000_000_000n; // only the USDC half crossed
    const logs = [keeperLegKept(ACCOUNT_A, CBZEC, KEPT), ...circleLogs(ACCOUNT_A, burned), burnedToSolana(ACCOUNT_A, burned, 1n, burned)];
    const c = await dispatcherOver(logs).confirmBurn(record());
    assert.equal(c.status, "CONFIRMED");
    const note = String((c as { note?: string }).note ?? "");
    assert.ok(
      mentionsKeptLeg(note),
      `attacker achieved: the cross-chain rung reported CONFIRMED ("${note}") while ${KEPT} base units of cbZEC (${CBZEC}) sat unsold in the Base account — the owner is never told, and Solana's repay is smaller than planned`
    );
    const s = summarizeBurns(logs, ACCOUNT_A, ROUTER) as unknown as { legsKept?: Map<string, bigint> };
    assert.equal(
      s.legsKept?.get(CBZEC.toLowerCase()),
      KEPT,
      "attacker achieved: summarizeBurns drops the router's KeeperLegKept, so nothing downstream of the burn receipt can tell the owner a leg was kept"
    );
  });

  it("zero burn (the close paid no USDC): the FAILED error names the kept leg, as repaidNothingError does on the unwind path", async () => {
    const logs = [keeperLegKept(ACCOUNT_A, CBZEC, KEPT), burnedToSolana(ACCOUNT_A, 0n, 1n, 0n)];
    const c = await dispatcherOver(logs).confirmBurn(record());
    assert.equal(c.status, "FAILED");
    const error = String((c as { error?: string }).error ?? "");
    assert.ok(
      mentionsKeptLeg(error),
      `attacker achieved: the whole position (${KEPT} base units of cbZEC) stayed unsold and the rung's FAILED only says "${error}" — the unsold leg, the reason nothing crossed, is not named`
    );
  });
});
