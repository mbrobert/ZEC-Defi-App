/**
 * TRIAGE BYPASS (2026-12-03, independent verifier) of RT-20261126-30 on main (bc51f90).
 *
 * 886f0db names the kept leg in confirmBurn's CONFIRMED `note` (the imported proof checks only that unit). But the
 * production consumer of that result, KeeperSolanaDispatcher.advanceBridge at stage burn-sent
 * (agent/src/solana/dispatcher.ts:550-553), turns a CONFIRMED burn into `{ status: "SENT", signature, bridge }` and
 * drops `note`; the monitor surfaces only `result.note` / `reason` / `error` (monitor.ts:856, :926). So on the CONFIRMED
 * path, the row's harm stands: the owner is never told that the leg sits unsold and only the USDC crossed. The rig is
 * the imported proof's own receipt, driven through the real KeeperBaseBurner and KeeperSolanaDispatcher.
 */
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
import { KeeperBaseBurner } from "../src/solana/baseBurner.js";
import { KeeperSolanaDispatcher, type SolanaDispatchRecord } from "../src/solana/dispatcher.js";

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


function burnSentRecord(): SolanaDispatchRecord {
  const now = "2026-11-26T04:00:00.000Z";
  return { key: "SoLAcc1111111111111111111111111111111111111:1:1:emergency-unwind", account: "SoLAcc1111111111111111111111111111111111111", episode: 1, seq: 1, action: "emergency-unwind", rung: "emergency", hf: 1.1, status: "SENT", attempts: 0, createdAt: now, updatedAt: now, bridge: { chain: "base", stage: "burn-sent", burnTxHash: TX, amountUsdc: "0", recipient: RECIPIENT, baseAccount: ACCOUNT_A } } as unknown as SolanaDispatchRecord;
}

function solanaOver(logs: Log[]) {
  const sink = memorySink();
  const log = new Logger(sink.sink, "debug");
  const baseBurner = new KeeperBaseBurner({ base: dispatcherOver(logs), fees: null, policy: {} as never, collateralAssetForProbe: "0x0000000000000000000000000000000000000001", log } as never);
  return { d: new KeeperSolanaDispatcher({ log, baseBurner } as never), lines: sink.lines as string[] };
}

describe("TRIAGE BYPASS RT-20261126-30: the kept leg's words reach the Solana record the owner is told from", () => {
  it("control: the zero-burn path (nothing crossed) names the kept leg in the Solana result's error", async () => {
    const { d } = solanaOver([keeperLegKept(ACCOUNT_A, CBZEC, KEPT), burnedToSolana(ACCOUNT_A, 0n, 1n, 0n)]);
    const r = await d.confirm(burnSentRecord());
    assert.equal(r.status, "FAILED");
    assert.ok(mentionsKeptLeg(String((r as { error?: string }).error)), JSON.stringify(r));
  });

  it("CONFIRMED burn that kept the cbZEC leg: the Solana result (what the monitor stores and emits) names the leg", async () => {
    const burned = 1_000_000_000n;
    const { d, lines } = solanaOver([keeperLegKept(ACCOUNT_A, CBZEC, KEPT), ...circleLogs(ACCOUNT_A, burned), burnedToSolana(ACCOUNT_A, burned, 1n, burned)]);
    const r = await d.confirm(burnSentRecord());
    assert.equal(r.status, "SENT", "harness check: the burn was confirmed and the crossing moved to burn-confirmed");
    assert.equal((r as { bridge?: { stage: string } }).bridge?.stage, "burn-confirmed", "harness check");
    const surfaced = [(r as { note?: string }).note, (r as { reason?: string }).reason, (r as { error?: string }).error].filter(Boolean).join(" | ");
    const logged = lines.some((l) => mentionsKeptLeg(String(l)));
    assert.ok(
      mentionsKeptLeg(surfaced),
      `BYPASS: confirmBurn's CONFIRMED note names the kept leg, but the Solana dispatcher drops it (result ${JSON.stringify(r)}; in a log line: ${logged}) — the monitor stores and emits nothing about ${KEPT} base units of cbZEC left unsold`
    );
  });
});
