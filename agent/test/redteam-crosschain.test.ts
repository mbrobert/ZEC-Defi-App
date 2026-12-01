/**
 * Red team 2026-11-21 — the cross-chain rung under a lying Circle, a lying or griefed Solana, and a receipt
 * carrying events from contracts that are not ours. Each test is one attack; passing means the attacker's
 * goal (a delivery to someone else, a delivery skipped, a burn or a repay "confirmed" that did not happen, a
 * poller held open) is NOT reached. Three of these were exploits on the day they were written and are fixed
 * in the same change: RT-1 (a pre-funded used-nonce address read as "delivered"), RT-2 (router events
 * accepted from any emitter), RT-3 (the deadline did not cover the response body), RT-4 (an attested record
 * whose bytes disagree with the record was delivered against the record's nonce).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { AddressLookupTableAccount, Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { createWalletClient, encodeAbiParameters, encodeEventTopics, getAddress, type Abi, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import {
  CCTP_DOMAINS,
  CCTP_V2_BASE,
  ladderFor,
  attestationPathByNonce,
  attestationPathByTx,
  encodeCctpBurnMessageV2,
  evmAddressToBytes32,
  parseAttestationResponse,
  type CctpBurnExpectation,
} from "@zyo/shared";
import { GRANT_SELECTORS, strategyRouterAbi } from "../src/abi/oilskin.js";
import { KeeperDispatcher, summarizeBurns, summarizeUnwinds } from "../src/dispatch/keeperDispatcher.js";
import { Logger, memorySink } from "../src/log.js";
import { AaveReader, aaveAddressesFromShared, reserveSpecsFromShared } from "../src/services/chain.js";
import { AbortedError } from "../src/services/deadline.js";
import { CircleAttestationClient } from "../src/solana/attestation.js";
import { CircleFeeClient } from "../src/solana/circleFees.js";
import { CCTP, feeRecipientTokenAccount, ixReceiveMessage, usedNoncePda } from "../src/solana/delivery.js";
import { KeeperSolanaDispatcher, type SolanaDispatchRecord } from "../src/solana/dispatcher.js";
import { OILSKIN_ERRORS, PK, ata } from "../src/solana/layouts.js";
import type { DispatchRecord } from "../src/store/keeperStore.js";
import type { Address } from "../src/types/evm.js";
import { ACCOUNT_A, CBBTC, FACTORY, USDC, newMockChain } from "./fixtures.js";
import { MockOilskin } from "./mockOilskin.js";
/** The 1.25 floor's ladder (1.23 / 1.16 / 1.09 / 1.05) these fixtures were written for; the shared default is the 1.13 floor's since Next up 89. */
const LADDER_125 = ladderFor(1.25);

// ------------------------------------------------------------------ a burn we made, and Circle's bytes for it

const ACCOUNT = Keypair.generate().publicKey;
const RECIPIENT = ata(ACCOUNT, PK.usdcMint);
const ATTACKER = Keypair.generate().publicKey;
const ATTACKER_ATA = ata(ATTACKER, PK.usdcMint);
const NONCE = new Uint8Array(32).fill(9);
const OTHER_NONCE = new Uint8Array(32).fill(7);
const hex = (u: Uint8Array) => ("0x" + Buffer.from(u).toString("hex")) as `0x${string}`;
const NONCE_HEX = hex(NONCE);
const RECIPIENT_HEX = hex(RECIPIENT.toBytes());
const AMOUNT = 4_000_000_000n;
const BURN_TX = "0x" + "ab".repeat(32);
const ATTESTATION_HEX = ("0x" + "11".repeat(130)) as `0x${string}`;

function msg(over: { nonce?: Uint8Array; recipient?: PublicKey; amount?: bigint; dest?: number; version?: number; maxFee?: bigint; feeExecuted?: bigint; hook?: Uint8Array } = {}): Uint8Array {
  return encodeCctpBurnMessageV2({
    version: over.version ?? 1,
    sourceDomain: CCTP_DOMAINS.base,
    destinationDomain: over.dest ?? CCTP_DOMAINS.solana,
    nonce: over.nonce ?? NONCE,
    sender: evmAddressToBytes32(CCTP_V2_BASE.tokenMessengerV2),
    recipient: new Uint8Array(32).fill(0xa6),
    destinationCaller: new Uint8Array(32),
    minFinalityThreshold: 1000,
    finalityThresholdExecuted: 1000,
    body: {
      version: 1,
      burnToken: evmAddressToBytes32("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"),
      mintRecipient: (over.recipient ?? RECIPIENT).toBytes(),
      amount: over.amount ?? AMOUNT,
      messageSender: evmAddressToBytes32("0x1646587E543bC2f63137bAa86F8598E1274aED78"),
      maxFee: over.maxFee ?? 400_000n,
      feeExecuted: over.feeExecuted ?? 400n,
      expirationBlock: 51_260_000n,
      hookData: over.hook ?? new Uint8Array(0),
    },
  });
}
const EXPECT: CctpBurnExpectation = { nonce: NONCE_HEX, mintRecipient: RECIPIENT_HEX, amount: AMOUNT, destinationDomain: CCTP_DOMAINS.solana };
const irisBody = (message: Uint8Array | string, over: Record<string, unknown> = {}) => ({
  messages: [{ eventNonce: NONCE_HEX, status: "complete", message: typeof message === "string" ? message : hex(message), attestation: ATTESTATION_HEX, ...over }],
});

// ------------------------------------------------------------------ 1. a lying attestation service (pure judgement)

describe("red team: a lying Circle attestation service", () => {
  it("RT-A1: a message for another burn under OUR eventNonce label (the bytes carry another nonce) is a mismatch", () => {
    assert.equal(parseAttestationResponse(irisBody(msg({ nonce: OTHER_NONCE })), EXPECT).kind, "mismatch");
  });
  it("RT-A2: a message whose mintRecipient is the attacker's token account is a mismatch", () => {
    const out = parseAttestationResponse(irisBody(msg({ recipient: ATTACKER_ATA })), EXPECT);
    assert.equal(out.kind, "mismatch");
  });
  it("RT-A3: a message for a different amount (larger or smaller) is a mismatch", () => {
    assert.equal(parseAttestationResponse(irisBody(msg({ amount: AMOUNT + 1n })), EXPECT).kind, "mismatch");
    assert.equal(parseAttestationResponse(irisBody(msg({ amount: 1n })), EXPECT).kind, "mismatch");
  });
  it("RT-A4: a message to another destination domain is a mismatch", () => {
    assert.equal(parseAttestationResponse(irisBody(msg({ dest: CCTP_DOMAINS.base })), EXPECT).kind, "mismatch");
  });
  it("RT-A5: a fee executed above the burn's own maxFee is a mismatch", () => {
    assert.equal(parseAttestationResponse(irisBody(msg({ feeExecuted: 500_000n, maxFee: 400_000n })), EXPECT).kind, "mismatch");
  });
  it("RT-A6: a V1 / unknown-version message and a truncated message are mismatches, never deliverable", () => {
    assert.equal(parseAttestationResponse(irisBody(msg({ version: 0 })), EXPECT).kind, "mismatch");
    assert.equal(parseAttestationResponse(irisBody(hex(msg()).slice(0, 200)), EXPECT).kind, "mismatch");
  });
  it("RT-A7: an attestation that is not whole 65-byte signatures is a mismatch; an empty or non-hex one is a wait", () => {
    assert.equal(parseAttestationResponse(irisBody(msg(), { attestation: "0x" + "11".repeat(64) }), EXPECT).kind, "mismatch");
    assert.equal(parseAttestationResponse(irisBody(msg(), { attestation: "0x" }), EXPECT).kind, "pending");
    assert.equal(parseAttestationResponse(irisBody(msg(), { attestation: "PENDING" }), EXPECT).kind, "pending");
  });
  it("RT-A8: a 'complete' answer with status not complete is never complete", () => {
    assert.equal(parseAttestationResponse(irisBody(msg(), { status: "pending_confirmations" }), EXPECT).kind, "pending");
  });
  it("RT-A9: a JSON body that smuggles `__proto__` neither pollutes Object.prototype nor yields a message", () => {
    const body = JSON.parse(`{"__proto__":{"messages":[{"eventNonce":"${NONCE_HEX}","status":"complete","message":"${hex(msg({ recipient: ATTACKER_ATA }))}","attestation":"${ATTESTATION_HEX}"}]},"constructor":{"prototype":{"polluted":1}}}`);
    assert.equal(parseAttestationResponse(body, EXPECT).kind, "not-found");
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
    assert.equal(({} as Record<string, unknown>).messages, undefined);
  });
  it("RT-A10: an 8 MB hookData message with one bad character at the end does not back-track the hex check (no ReDoS)", () => {
    const big = hex(msg({ hook: new Uint8Array(4 * 1024 * 1024) })) + "zz";
    const t0 = Date.now();
    const out = parseAttestationResponse(irisBody(big), EXPECT);
    assert.equal(out.kind, "pending");
    assert.ok(Date.now() - t0 < 2_000, `took ${Date.now() - t0} ms`);
  });
  it("RT-A11: query-string injection through the tx hash or nonce is refused before any URL is built", () => {
    assert.throws(() => attestationPathByTx(6, "0x" + "ab".repeat(31) + "&nonce=0x00"));
    assert.throws(() => attestationPathByNonce(6, "../../admin"));
    assert.throws(() => attestationPathByNonce(-1, NONCE_HEX));
  });
});

// ------------------------------------------------------------------ 2. the transport: slow-loris, aborts, schemes

/** A Response whose headers arrive at once and whose body never finishes until the request is aborted. */
function trickle(init: RequestInit | undefined): Response {
  const signal = init?.signal as AbortSignal | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode('{"messages":['));
      signal?.addEventListener("abort", () => c.error(signal.reason ?? new Error("aborted")), { once: true });
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
}
const quietLog = () => new Logger(memorySink().sink, "debug");

describe("red team: the Circle transport", () => {
  it("RT-3 (fixed): a slow-loris attestation body is cut at the deadline and reads as unavailable, not a hang", async () => {
    const c = new CircleAttestationClient({ baseUrl: "https://iris.example", deadlineMs: 80, log: quietLog(), fetchImpl: (async (_u: unknown, init?: RequestInit) => trickle(init)) as typeof fetch });
    const t0 = Date.now();
    const out = await Promise.race([c.byNonce(6, NONCE_HEX, EXPECT), new Promise<"hung">((r) => setTimeout(() => r("hung"), 1_500))]);
    assert.notEqual(out, "hung", "the body read outlived the deadline");
    assert.equal((out as { kind: string }).kind, "unavailable");
    assert.ok(Date.now() - t0 < 1_000);
  });
  it("RT-3 (fixed): a tick abort during the body unwinds as AbortedError rather than waiting on the server", async () => {
    const c = new CircleAttestationClient({ baseUrl: "https://iris.example", deadlineMs: 60_000, log: quietLog(), fetchImpl: (async (_u: unknown, init?: RequestInit) => trickle(init)) as typeof fetch });
    const tick = new AbortController();
    setTimeout(() => tick.abort(new Error("tick over")), 50);
    const out = await Promise.race([c.byNonce(6, NONCE_HEX, EXPECT, tick.signal).then(() => "returned", (e) => e), new Promise<"hung">((r) => setTimeout(() => r("hung"), 1_500))]);
    assert.ok(out instanceof AbortedError, `got ${String(out)}`);
  });
  it("RT-3 (fixed): the fee client's body is under the same deadline — a trickling fee answer degrades to 'unread', it does not stall the burn", async () => {
    const c = new CircleFeeClient({ baseUrl: "https://iris.example", deadlineMs: 80, log: quietLog(), fetchImpl: (async (_u: unknown, init?: RequestInit) => trickle(init)) as typeof fetch });
    const out = await Promise.race([c.finalityInputs(CCTP_DOMAINS.base, CCTP_DOMAINS.solana), new Promise<"hung">((r) => setTimeout(() => r("hung"), 1_500))]);
    assert.notEqual(out, "hung");
    assert.equal((out as { fees: unknown }).fees, null);
  });
  it("RT-A12: an HTML error page or a non-JSON body is 'unavailable' (a wait), never a mismatch that would end the rung", async () => {
    const c = new CircleAttestationClient({ baseUrl: "https://iris.example", deadlineMs: 500, log: quietLog(), fetchImpl: (async () => new Response("<html>oops</html>", { status: 200 })) as typeof fetch });
    assert.equal((await c.byNonce(6, NONCE_HEX, EXPECT)).kind, "unavailable");
  });
  it("RT-A13: the attestation base URL must be http(s) — file:, data: and javascript: are refused at construction", () => {
    for (const u of ["file:///etc/passwd", "data:application/json,{}", "javascript:alert(1)", "not a url"]) {
      assert.throws(() => new CircleAttestationClient({ baseUrl: u, deadlineMs: 100, log: quietLog() }), RangeError, u);
    }
  });
  it("RT-A14: a full lying round trip — Circle answers 'complete' with a message paying the attacker — returns mismatch through the real client", async () => {
    const c = new CircleAttestationClient({ baseUrl: "https://iris.example", deadlineMs: 500, log: quietLog(), fetchImpl: (async () => new Response(JSON.stringify(irisBody(msg({ recipient: ATTACKER_ATA }))), { status: 200 })) as typeof fetch });
    assert.equal((await c.byNonce(6, NONCE_HEX, EXPECT)).kind, "mismatch");
  });
});

// ------------------------------------------------------------------ 3. the delivery instruction and the stage machine

describe("red team: the Solana delivery", () => {
  const keeper = Keypair.generate().publicKey;
  const feeAta = feeRecipientTokenAccount(new PublicKey(Buffer.alloc(32)), PK.usdcMint);
  const att = Uint8Array.from(Buffer.from(ATTESTATION_HEX.slice(2), "hex"));

  it("RT-D1: a message paying the attacker cannot be built into a delivery naming the user's account", () => {
    assert.throws(() => ixReceiveMessage({ payer: keeper, caller: keeper, recipientTokenAccount: RECIPIENT, feeRecipientTokenAccount: feeAta }, msg({ recipient: ATTACKER_ATA }), att), /pays/);
  });
  it("RT-D2: a message to another domain, or a 64-byte attestation, cannot be built", () => {
    assert.throws(() => ixReceiveMessage({ payer: keeper, caller: keeper, recipientTokenAccount: RECIPIENT, feeRecipientTokenAccount: feeAta }, msg({ dest: 0 }), att), /domain/);
    assert.throws(() => ixReceiveMessage({ payer: keeper, caller: keeper, recipientTokenAccount: RECIPIENT, feeRecipientTokenAccount: feeAta }, msg(), new Uint8Array(64)), /65-byte/);
  });
});

function record(stage: NonNullable<SolanaDispatchRecord["bridge"]>["stage"], over: Record<string, unknown> = {}): SolanaDispatchRecord {
  const now = "2026-11-21T00:00:00.000Z";
  return {
    key: `${ACCOUNT.toBase58()}:1:1:derisk`, account: ACCOUNT.toBase58(), episode: 1, seq: 1, action: "derisk", rung: "derisk", hf: 1.1, status: "SENT", attempts: 1, createdAt: now, updatedAt: now,
    bridge: { chain: "base", stage, burnTxHash: BURN_TX, amountUsdc: AMOUNT.toString(), nonce: NONCE_HEX, recipient: RECIPIENT_HEX, messageHex: hex(msg()), attestationHex: ATTESTATION_HEX, ...over },
  };
}

/** A Solana with a lookup table that carries the delivery, a used-nonce account the test controls, and a send log. */
function deliveryRig(usedNonce: (key: PublicKey) => { data: Buffer; owner: PublicKey; lamports: number; executable: boolean } | null) {
  const keeper = Keypair.generate();
  const tableKey = Keypair.generate().publicKey;
  const feeAta = feeRecipientTokenAccount(new PublicKey(Buffer.alloc(32)), PK.usdcMint);
  const ix = ixReceiveMessage({ payer: keeper.publicKey, caller: keeper.publicKey, recipientTokenAccount: RECIPIENT, feeRecipientTokenAccount: feeAta }, msg(), Uint8Array.from(Buffer.from(ATTESTATION_HEX.slice(2), "hex")));
  const ix2 = ixReceiveMessage({ payer: keeper.publicKey, caller: keeper.publicKey, recipientTokenAccount: RECIPIENT, feeRecipientTokenAccount: feeAta }, msg({ nonce: OTHER_NONCE }), Uint8Array.from(Buffer.from(ATTESTATION_HEX.slice(2), "hex")));
  const sent: Uint8Array[] = [];
  const connection = {
    getAccountInfo: async (key: PublicKey) => {
      if (key.equals(usedNoncePda(NONCE)) || key.equals(usedNoncePda(OTHER_NONCE))) return usedNonce(key);
      return { data: Buffer.alloc(177), owner: PK.tokenProgram, lamports: 1, executable: false };
    },
    getAddressLookupTable: async () => ({ value: new AddressLookupTableAccount({ key: tableKey, state: { deactivationSlot: (1n << 64n) - 1n, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, authority: undefined, addresses: [...new Set([...ix.keys, ...ix2.keys].map((k) => k.pubkey.toBase58()))].map((k) => new PublicKey(k)) } }) }),
    getLatestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 100 }),
    simulateTransaction: async () => ({ value: { err: null, logs: [] } }),
    sendRawTransaction: async (raw: Uint8Array) => {
      sent.push(raw);
      return "5".repeat(88);
    },
    confirmTransaction: async () => ({ value: { err: null } }),
  } as never;
  const d = new KeeperSolanaDispatcher({
    connection, reader: {} as never, programId: Keypair.generate().publicKey, keeper,
    rungs: [{ id: 0, disarmHf: 1.25 }, { id: 1, disarmHf: 1.18 }, { id: 2, disarmHf: 1.11 }, { id: 3, disarmHf: 1.07 }],
    rungIndex: () => 2,
    valuationParams: { priceMaxAgeS: 180, independentMaxAgeS: 120, oracleDeviationBps: 200, hfToleranceBps: 100, requireIndependent: false },
    saleDiscountBps: 0, keeperMaxSaleUsdc: 0n, planMarginBps: 50, confirmTimeoutMs: 2_000, idlErrors: OILSKIN_ERRORS,
    log: quietLog(), attestation: null, cctpLookupTable: tableKey,
  });
  return { d, sent };
}

describe("red team: griefing and tampering the crossing's last leg", () => {
  it("RT-1 (fixed): a griefer who funds the used-nonce PDA with rent (a system-owned, empty account) does NOT make the keeper skip the delivery", async () => {
    const r = deliveryRig(() => ({ data: Buffer.alloc(0), owner: SystemProgram.programId, lamports: 890_880, executable: false }));
    const out = await r.d.confirm(record("attested"));
    assert.equal(r.sent.length, 1, `the keeper must still deliver; got ${JSON.stringify(out)}`);
    assert.equal(out.status, "CONFIRMED");
    assert.ok(out.status === "CONFIRMED" && out.bridge?.deliveryTx, "a real delivery signature, not 'already delivered'");
  });
  it("RT-1: an account the transmitter owns at the used-nonce address IS a delivery — nothing is sent twice", async () => {
    const r = deliveryRig(() => ({ data: Buffer.alloc(9), owner: CCTP.messageTransmitter, lamports: 1, executable: false }));
    const out = await r.d.confirm(record("attested"));
    assert.equal(r.sent.length, 0);
    assert.equal(out.status, "CONFIRMED");
  });
  it("RT-4 (fixed): an edited record whose message carries another nonce than the record is refused permanently — neither judged by one nonce nor delivered against another", async () => {
    // the record's nonce is already used (so it would read 'delivered'), the message's nonce is not
    const r = deliveryRig((k) => (k.equals(usedNoncePda(NONCE)) ? { data: Buffer.alloc(9), owner: CCTP.messageTransmitter, lamports: 1, executable: false } : null));
    const out = await r.d.confirm(record("attested", { messageHex: hex(msg({ nonce: OTHER_NONCE })) }));
    assert.equal(out.status, "REFUSED", JSON.stringify(out));
    assert.equal(r.sent.length, 0);
  });
  it("RT-4 (fixed): an edited record whose amount disagrees with the attested bytes is refused, nothing sent", async () => {
    const r = deliveryRig(() => null);
    const out = await r.d.confirm(record("attested", { amountUsdc: (AMOUNT * 10n).toString() }));
    assert.equal(out.status, "REFUSED", JSON.stringify(out));
    assert.equal(r.sent.length, 0);
  });
  it("RT-D3: an edited record that names the attacker as recipient is refused before any read", async () => {
    const r = deliveryRig(() => null);
    const out = await r.d.confirm(record("attested", { recipient: hex(ATTACKER_ATA.toBytes()), messageHex: hex(msg({ recipient: ATTACKER_ATA })) }));
    assert.equal(out.status, "REFUSED");
    assert.equal(r.sent.length, 0);
  });
  it("RT-D4: an edited record whose message pays the attacker but whose recipient field was deleted still cannot deliver to the attacker", async () => {
    const r = deliveryRig(() => null);
    const out = await r.d.confirm(record("attested", { recipient: undefined, messageHex: hex(msg({ recipient: ATTACKER_ATA })) }));
    assert.notEqual(out.status, "CONFIRMED");
    assert.equal(r.sent.length, 0);
  });
  it("RT-D5: Circle's mismatch at burn-confirmed (through the real client) never delivers, never confirms, and — answered three times running — ends the rung", async () => {
    const r = deliveryRig(() => null);
    const client = new CircleAttestationClient({ baseUrl: "https://iris.example", deadlineMs: 500, log: quietLog(), fetchImpl: (async () => new Response(JSON.stringify(irisBody(msg({ recipient: ATTACKER_ATA }))), { status: 200 })) as typeof fetch });
    (r.d as unknown as { d: { attestation: unknown } }).d.attestation = client;
    // One wrong answer cannot end the rung (that would abandon a burn in flight and buy a second one); it
    // cannot move the stage or deliver either. The count rides on the record from tick to tick.
    let over: Record<string, unknown> = { messageHex: undefined, attestationHex: undefined };
    for (const seen of [1, 2]) {
      const out = await r.d.confirm(record("burn-confirmed", over));
      assert.equal(out.status, "SENT");
      if (out.status !== "SENT") return;
      assert.equal(out.bridge?.stage, "burn-confirmed");
      assert.equal(out.bridge?.attestationMismatches, seen);
      assert.equal(out.bridge?.attestationHex, undefined, "the attacker's bytes are never written to the record");
      over = { ...over, attestationMismatches: seen };
    }
    const last = await r.d.confirm(record("burn-confirmed", over));
    assert.equal(last.status, "FAILED");
    if (last.status === "FAILED") assert.equal(last.permanent, true);
    assert.equal(r.sent.length, 0);
  });
});

// ------------------------------------------------------------------ 4. receipts carrying someone else's events (Base)

const ROUTER = getAddress("0x2000000000000000000000000000000000000001") as Address;
const LP_VENUE = getAddress("0x2000000000000000000000000000000000000002") as Address;
const EVIL = getAddress("0x00000000000000000000000000000000000e0111") as Address;
const KEY = ("0x" + "42".repeat(32)) as Hex;
const KEEPER = privateKeyToAccount(KEY).address;
const POOL_A = ("0x" + "aa".repeat(32)) as Hex;
const SQRT_P = 5_000_000_000_000_000_000_000_000_000n;
const B32_RECIPIENT = ("0x" + "22".repeat(32)) as Hex;
const CFG = { deadlineMs: 500, bandToleranceBps: 100, bandMaxToleranceBps: 500, txDeadlineS: 120, priceMaxAgeS: 3 * 3600, oracleDeviationBps: 300, hfToleranceBps: 100, swapMaxSlippageBps: 100, maxValueProbes: 24, grantExpiryWarnS: 7 * 86_400 };

function encodeLog(abi: Abi, eventName: string, args: Record<string, unknown>, address: Address) {
  const item = abi.find((x) => x.type === "event" && x.name === eventName) as unknown as { inputs: { name: string; type: string; indexed?: boolean }[] };
  const indexed = Object.fromEntries(item.inputs.filter((i) => i.indexed).map((i) => [i.name, args[i.name]]));
  const topics = encodeEventTopics({ abi, eventName, args: indexed } as never) as Hex[];
  const rest = item.inputs.filter((i) => !i.indexed);
  const data = encodeAbiParameters(rest as never, rest.map((i) => args[i.name]) as never);
  return { address, topics, data };
}

function baseRecord(action: string, over: Partial<DispatchRecord> = {}): DispatchRecord {
  const now = "2026-11-21T00:00:00.000Z";
  return { key: `${ACCOUNT_A.toLowerCase()}:1:1:${action}`, account: ACCOUNT_A.toLowerCase() as Address, episode: 1, seq: 1, action, rung: "emergency", hf: 1.1, status: "PENDING", attempts: 0, createdAt: now, updatedAt: now, ...over };
}

describe("red team: events from an emitter that is not the router", () => {
  it("RT-2 (fixed): a BurnedToSolana logged by another contract in the call tree is not counted as our router's burn", () => {
    const spoof = encodeLog(strategyRouterAbi as Abi, "BurnedToSolana", { account: ACCOUNT_A, amount: 5n, recipient: B32_RECIPIENT, maxFee: 0n, minFinalityThreshold: 1000, closed: 1n, failedCount: 0n, usdcFromLp: 5n }, EVIL);
    const s = summarizeBurns([spoof] as never, ACCOUNT_A, ROUTER);
    assert.equal(s.events, 0);
    assert.equal(s.burned, 0n);
  });
  it("RT-2 (fixed): a LeveragedLpUnwound / VenueRepaid from another emitter does not make a repay that never happened look like protection", () => {
    const item = (strategyRouterAbi as Abi).find((x) => x.type === "event" && x.name === "LeveragedLpUnwound") as unknown as { inputs: { name: string; type: string }[] };
    const args: Record<string, unknown> = {};
    for (const i of item.inputs) args[i.name] = i.type === "address" ? ACCOUNT_A : i.type.startsWith("uint") ? 1_000_000n : i.type === "bool" ? true : i.type === "bytes32" ? POOL_A : "0x";
    const spoof = encodeLog(strategyRouterAbi as Abi, "LeveragedLpUnwound", args, EVIL);
    assert.equal(summarizeUnwinds([spoof] as never, ACCOUNT_A).events, 1, "control: without the router filter the spoof counts");
    const s = summarizeUnwinds([spoof] as never, ACCOUNT_A, ROUTER);
    assert.equal(s.events, 0);
    assert.equal(s.repaid, 0n);
  });

  it("RT-2 (fixed): confirmBurn on a receipt whose BurnedToSolana came from another contract is FAILED, not CONFIRMED", async () => {
    const chain = newMockChain();
    const oil = new MockOilskin(chain, { router: ROUTER, lpVenue: LP_VENUE });
    oil.install([ACCOUNT_A]);
    oil.poolPrices.set(POOL_A, SQRT_P);
    const client = chain.publicClient();
    const wallet = createWalletClient({ account: privateKeyToAccount(KEY), chain: base, transport: chain.transport() });
    const reader = new AaveReader(client, aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 500 });
    const notifier = { failures: 0, channels: ["test"], hasPersonChannel: true, deliver: async () => ({ personReached: true }) };
    const dispatcher = new KeeperDispatcher({ client, wallet, keeper: KEEPER, router: ROUTER, lpVenue: LP_VENUE, usdc: USDC, factory: FACTORY, reader, ladder: LADDER_125, log: quietLog(), config: CFG, now: () => new Date(Number(chain.nowS) * 1000), notifier });
    oil.grant(KEEPER, ROUTER, GRANT_SELECTORS["StrategyRouter.closeLpAndBurn"], {});
    oil.setPositions(ACCOUNT_A, [{ id: 1n, poolId: POOL_A }]);
    oil.defaultCloseYield = { usdc: 1_000_000_000n, other: 0n };
    oil.solanaRecipients.set(ACCOUNT_A.toLowerCase(), B32_RECIPIENT);
    const res = await dispatcher.dispatchBurn({ record: baseRecord("burn-emergency"), usdcNeeded: null, expectedRecipient: B32_RECIPIENT, collateralAssetForProbe: CBBTC, maxFeeBps: 2, minFinalityThreshold: 1000 });
    assert.equal(res.status, "SENT");
    const tx = (res as { txHash: Hex }).txHash;
    const ok = await dispatcher.confirmBurn(baseRecord("burn-emergency", { status: "SENT", txHash: tx }));
    assert.equal(ok.status, "CONFIRMED", "control: the honest receipt confirms");
    // the attacker's version: the same three events, but the router's one re-emitted by another address
    const rc = chain.receipts.get(tx.toLowerCase())!;
    chain.receipts.set(tx.toLowerCase(), { ...rc, logs: (rc.logs ?? []).map((l) => (l.address.toLowerCase() === ROUTER.toLowerCase() ? { ...l, address: EVIL } : l)) });
    const spoofed = await dispatcher.confirmBurn(baseRecord("burn-emergency", { status: "SENT", txHash: tx }));
    assert.equal(spoofed.status, "FAILED", JSON.stringify(spoofed));
  });
});
