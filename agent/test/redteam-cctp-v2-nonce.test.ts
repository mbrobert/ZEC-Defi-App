/**
 * RED TEAM RT-20261124-14 — the keeper takes a CCTP V2 burn's identity from the SOURCE MessageSent, whose nonce
 * Circle's real MessageTransmitterV2 leaves empty (`MessageV2._formatMessageForRelay` writes EMPTY_NONCE =
 * bytes32(0), finalityThresholdExecuted 0; `BurnMessageV2` writes feeExecuted 0 and expirationBlock 0). Iris
 * assigns the nonce at attestation (the recorded live answer docs/research/cctp-attestation-a9cb6989.json
 * carries the hash-shaped eventNonce 0x25b3…). The record's nonce is therefore 0x00…0, every byNonce ask
 * misses, and the crossing waits for ever as SENT with no attempt charged.
 *
 * Attacker: none needed — this is the real Circle contracts plus ordinary market drift. What "the attack"
 * achieves: a Base LP unwound and burned whose USDC is never delivered, and a Solana position left in the
 * stall window and then with re-arming blocked for good.
 *
 * Passing = the attack fails (the burn's identity is not the empty placeholder, and the crossing reaches
 * Circle's attested message). On today's code both assertions fail.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { encodeAbiParameters, encodeEventTopics, type Abi, type Hex } from "viem";
import { CCTP_DOMAINS, CCTP_V2_BASE, encodeCctpBurnMessageV2, evmAddressToBytes32 } from "@zyo/shared";
import { cctpMessengerAbi, cctpTransmitterAbi, strategyRouterAbi } from "../src/abi/oilskin.js";
import { KeeperDispatcher, summarizeBurns } from "../src/dispatch/keeperDispatcher.js";
import type { BurnResult } from "../src/dispatch/types.js";
import { Logger, memorySink } from "../src/log.js";
import { CircleAttestationClient } from "../src/solana/attestation.js";
import { CCTP, usedNoncePda } from "../src/solana/delivery.js";
import { KeeperSolanaDispatcher, type BaseBurner, type SolanaDispatchRecord } from "../src/solana/dispatcher.js";
import { OILSKIN_ERRORS, PK, ata } from "../src/solana/layouts.js";
import type { DispatchRecord } from "../src/store/keeperStore.js";
import type { Address } from "../src/types/evm.js";

const hex = (u: Uint8Array) => ("0x" + Buffer.from(u).toString("hex")) as `0x${string}`;
const SOL_ACCOUNT = Keypair.generate().publicKey;
const RECIPIENT = ata(SOL_ACCOUNT, PK.usdcMint);
const RECIPIENT_HEX = hex(RECIPIENT.toBytes());
const BASE_ACCOUNT = "0x1646587E543bC2f63137bAa86F8598E1274aED78" as Address;
const ROUTER = "0x00000000000000000000000000000000000000a1" as Address;
const TRANSMITTER = "0x81D40F21F12A8F0E3252Bccb954D722d4c464B64" as Address;
const BURN_TX = ("0x" + "ab".repeat(32)) as Hex;
const AMOUNT = 4_000_000_000n;
const MAX_FEE = 400_000n;
const EMPTY = new Uint8Array(32);
const EMPTY_HEX = hex(EMPTY);
const CIRCLE_NONCE = new Uint8Array(32).fill(9); // what Iris assigns at attestation
const CIRCLE_NONCE_HEX = hex(CIRCLE_NONCE);
const ATTESTATION_HEX = ("0x" + "11".repeat(130)) as `0x${string}`;

function v2Message(o: { nonce: Uint8Array; finality: number; fee: bigint; expiry: bigint }): Uint8Array {
  return encodeCctpBurnMessageV2({
    version: 1,
    sourceDomain: CCTP_DOMAINS.base,
    destinationDomain: CCTP_DOMAINS.solana,
    nonce: o.nonce,
    sender: evmAddressToBytes32(CCTP_V2_BASE.tokenMessengerV2),
    recipient: new Uint8Array(32).fill(0xa6),
    destinationCaller: new Uint8Array(32),
    minFinalityThreshold: 1000,
    finalityThresholdExecuted: o.finality,
    body: {
      version: 1,
      burnToken: evmAddressToBytes32("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"),
      mintRecipient: RECIPIENT.toBytes(),
      amount: AMOUNT,
      messageSender: evmAddressToBytes32(BASE_ACCOUNT),
      maxFee: MAX_FEE,
      feeExecuted: o.fee,
      expirationBlock: o.expiry,
      hookData: new Uint8Array(0),
    },
  });
}
// What MessageTransmitterV2.sendMessage emits on Base: Circle's fields left empty.
const SOURCE_HEX = hex(v2Message({ nonce: EMPTY, finality: 0, fee: 0n, expiry: 0n }));
// What Iris later serves and signs: nonce, finality, fee and expiry filled.
const ATTESTED_HEX = hex(v2Message({ nonce: CIRCLE_NONCE, finality: 1000, fee: 400n, expiry: 51_260_000n }));

function encodeLog(abi: Abi, eventName: string, args: Record<string, unknown>, address: Address) {
  const item = abi.find((x) => x.type === "event" && x.name === eventName) as unknown as { inputs: { name: string; type: string; indexed?: boolean }[] };
  const indexed = Object.fromEntries(item.inputs.filter((i) => i.indexed).map((i) => [i.name, args[i.name]]));
  const topics = encodeEventTopics({ abi, eventName, args: indexed } as never) as Hex[];
  const rest = item.inputs.filter((i) => !i.indexed);
  const data = encodeAbiParameters(rest as never, rest.map((i) => args[i.name]) as never);
  return { address, topics, data };
}

/** The closeLpAndBurn receipt as Base would really log it: transmitter MessageSent, messenger DepositForBurn, router BurnedToSolana. */
function burnReceiptLogs() {
  return [
    encodeLog(cctpTransmitterAbi as unknown as Abi, "MessageSent", { message: SOURCE_HEX }, TRANSMITTER),
    encodeLog(
      cctpMessengerAbi as unknown as Abi,
      "DepositForBurn",
      { burnToken: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", amount: AMOUNT, depositor: BASE_ACCOUNT, mintRecipient: RECIPIENT_HEX, destinationDomain: CCTP_DOMAINS.solana, destinationTokenMessenger: "0x" + "a6".repeat(32), destinationCaller: "0x" + "00".repeat(32), maxFee: MAX_FEE, minFinalityThreshold: 1000, hookData: "0x" },
      CCTP_V2_BASE.tokenMessengerV2 as Address
    ),
    encodeLog(strategyRouterAbi as Abi, "BurnedToSolana", { account: BASE_ACCOUNT, amount: AMOUNT, recipient: RECIPIENT_HEX, maxFee: MAX_FEE, minFinalityThreshold: 1000, closed: 1n, failedCount: 0n, usdcFromLp: AMOUNT }, ROUTER),
  ];
}

/** The real Base dispatcher's confirmBurn, reading the receipt above (only getTransactionReceipt and the deadline are used). */
function baseDispatcher() {
  const client = { getTransactionReceipt: async () => ({ status: "success", logs: burnReceiptLogs() }) };
  return new KeeperDispatcher({ client, router: ROUTER, config: { deadlineMs: 2_000 } } as never);
}

/** Iris as it behaves for a V2 burn: it knows the message by its burn tx and by the nonce IT assigned; nothing else. */
function irisFetch(asks: string[]): typeof fetch {
  return (async (input: string | URL) => {
    const url = String(input);
    asks.push(url);
    const q = new URL(url).searchParams;
    const known = q.get("transactionHash")?.toLowerCase() === BURN_TX.toLowerCase() || q.get("nonce")?.toLowerCase() === CIRCLE_NONCE_HEX;
    if (!known) return new Response(JSON.stringify({ error: "Message not found" }), { status: 404 });
    return new Response(JSON.stringify({ messages: [{ eventNonce: CIRCLE_NONCE_HEX, cctpVersion: 2, status: "complete", message: ATTESTED_HEX, attestation: ATTESTATION_HEX, delayReason: null }] }), { status: 200 });
  }) as unknown as typeof fetch;
}

function solanaRig(asks: string[]) {
  const sink = memorySink();
  const log = new Logger(sink.sink, "debug");
  const base = baseDispatcher();
  const burner: BaseBurner = {
    dispatch: async () => ({ status: "REFUSED", reason: "not used here" }) as BurnResult,
    // The production adapter (solana/baseBurner.ts) hands the Base dispatcher an EVM-shaped record carrying the burn hash.
    confirm: async (rec) => {
      const now = "2026-11-24T00:00:00.000Z";
      const r: DispatchRecord = { key: rec.key, account: BASE_ACCOUNT, episode: 1, seq: 1, action: "burn-derisk", rung: "derisk", hf: 1.1, status: "SENT", attempts: 1, createdAt: now, updatedAt: now, txHash: rec.bridge?.burnTxHash as Hex } as DispatchRecord;
      return base.confirmBurn(r);
    },
  };
  // Circle has already recorded the delivery under ITS nonce (someone relayed it), so a correct keeper finishes without a validator.
  const connection = {
    getAccountInfo: async (key: PublicKey) =>
      key.equals(usedNoncePda(CIRCLE_NONCE)) ? { data: Buffer.alloc(9), owner: CCTP.messageTransmitter, lamports: 1, executable: false } : { data: Buffer.alloc(177), owner: PK.tokenProgram, lamports: 1, executable: false },
  } as never;
  const d = new KeeperSolanaDispatcher({
    connection,
    reader: {} as never,
    programId: Keypair.generate().publicKey,
    keeper: Keypair.generate(),
    rungs: [{ id: 0, disarmHf: 1.25 }, { id: 1, disarmHf: 1.18 }, { id: 2, disarmHf: 1.11 }, { id: 3, disarmHf: 1.07 }],
    rungIndex: () => 2,
    valuationParams: { priceMaxAgeS: 180, independentMaxAgeS: 120, oracleDeviationBps: 200, hfToleranceBps: 100, requireIndependent: false },
    saleDiscountBps: 0,
    keeperMaxSaleUsdc: 0n,
    planMarginBps: 50,
    confirmTimeoutMs: 2_000,
    idlErrors: OILSKIN_ERRORS,
    log,
    baseBurner: burner,
    attestation: new CircleAttestationClient({ baseUrl: "https://iris.invalid", deadlineMs: 2_000, fetchImpl: irisFetch(asks), log }),
  });
  return { d, lines: sink.lines as string[] };
}

function burnSentRecord(): SolanaDispatchRecord {
  const now = "2026-11-24T00:00:00.000Z";
  return {
    key: `${SOL_ACCOUNT.toBase58()}:1:1:derisk`,
    account: SOL_ACCOUNT.toBase58(),
    episode: 1,
    seq: 1,
    action: "derisk",
    rung: "derisk",
    hf: 1.1,
    status: "SENT",
    attempts: 1,
    createdAt: now,
    updatedAt: now,
    bridge: { chain: "base", stage: "burn-sent", burnTxHash: BURN_TX, amountUsdc: AMOUNT.toString(), recipient: RECIPIENT_HEX },
  };
}

describe("RED TEAM RT-20261124-14: a CCTP V2 burn identified by the source MessageSent's empty nonce", () => {
  it("control: the source message really does carry the empty nonce Circle's transmitter writes", () => {
    assert.equal(SOURCE_HEX.slice(2 + 12 * 2, 2 + 44 * 2), "00".repeat(32), "header bytes 12..44 of the source message are zero");
    const s = summarizeBurns(burnReceiptLogs() as never, BASE_ACCOUNT, ROUTER);
    assert.equal(s.burned, AMOUNT, "control: the receipt is read as our burn");
    assert.ok(s.message, "control: the MessageSent was found");
  });

  it("the burn's recorded identity is not the empty placeholder nonce", async () => {
    const r = await baseDispatcher().confirmBurn({ key: "k", account: BASE_ACCOUNT, episode: 1, seq: 1, action: "burn-derisk", rung: "derisk", hf: 1.1, status: "SENT", attempts: 1, createdAt: "x", updatedAt: "x", txHash: BURN_TX } as DispatchRecord);
    assert.equal(r.status, "CONFIRMED", `control: the burn receipt confirms (${JSON.stringify(r)})`);
    assert.notEqual(
      r.bridge?.nonce?.toLowerCase(),
      EMPTY_HEX,
      "ATTACK WORKS: confirmBurn recorded the burn under nonce 0x00…0 — the placeholder every V2 burn carries at source — so Circle can never be asked for it by nonce"
    );
  });

  it("the crossing reaches Circle's attested message instead of waiting as SENT for ever", async () => {
    const asks: string[] = [];
    const r = solanaRig(asks);
    let rec = burnSentRecord();
    const stages: string[] = [];
    for (let tick = 0; tick < 6; tick++) {
      const out = await r.d.confirm(rec);
      stages.push(`${out.status}:${"bridge" in out ? out.bridge?.stage : "-"}`);
      if (out.status !== "SENT" || !out.bridge) break;
      rec = { ...rec, bridge: out.bridge };
    }
    const last = stages[stages.length - 1];
    const asked = asks.map((u) => new URL(u).search).join(" ");
    assert.ok(
      /attested|delivered/.test(last),
      `ATTACK WORKS: after ${stages.length} ticks the crossing is stuck at ${last} (stages ${stages.join(" → ")}); the keeper asked Iris only ${asked} — the burned USDC is never delivered and the rung waits silently, no attempt charged`
    );
  });
});
