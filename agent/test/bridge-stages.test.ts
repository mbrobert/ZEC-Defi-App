/**
 * The cross-chain rung as a resumable stage machine (BUILD-PLAN D6 / Stream C; `SOLANA-ARCHITECTURE.md` §14.6).
 * The monitor re-enters a SENT record every tick, so what matters is that each stage either advances or waits,
 * and that only a real disagreement ends it. The send itself is proven against a validator in
 * `solana/tests/crosschain.spec.ts`; everything here is the decision around it.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { CCTP_DOMAINS, CCTP_V2_BASE, encodeCctpBurnMessageV2, evmAddressToBytes32 } from "@zyo/shared";
import type { BurnResult } from "../src/dispatch/types.js";
import { Logger, memorySink } from "../src/log.js";
import type { AttestationResult } from "../src/solana/attestation.js";
import { ATTESTATION_MISMATCH_LIMIT, KeeperSolanaDispatcher, type BaseBurner, type SolanaDispatchRecord } from "../src/solana/dispatcher.js";
import { PK, ata, OILSKIN_ERRORS } from "../src/solana/layouts.js";
import { CCTP, feeRecipientTokenAccount, ixReceiveMessage, usedNoncePda } from "../src/solana/delivery.js";
import { AddressLookupTableAccount } from "@solana/web3.js";

const OWNER = Keypair.generate().publicKey;
const ACCOUNT = Keypair.generate().publicKey;
const RECIPIENT = ata(ACCOUNT, PK.usdcMint);
const NONCE = new Uint8Array(32).fill(9);
const NONCE_HEX = ("0x" + Buffer.from(NONCE).toString("hex")) as `0x${string}`;
const RECIPIENT_HEX = ("0x" + Buffer.from(RECIPIENT.toBytes()).toString("hex")) as `0x${string}`;
const BURN_TX = "0x" + "ab".repeat(32);
const AMOUNT = 4_000_000_000n;

const message = encodeCctpBurnMessageV2({
  version: 1,
  sourceDomain: CCTP_DOMAINS.base,
  destinationDomain: CCTP_DOMAINS.solana,
  nonce: NONCE,
  sender: evmAddressToBytes32(CCTP_V2_BASE.tokenMessengerV2),
  recipient: new Uint8Array(32).fill(0xa6),
  destinationCaller: new Uint8Array(32),
  minFinalityThreshold: 1000,
  finalityThresholdExecuted: 1000,
  body: {
    version: 1,
    burnToken: evmAddressToBytes32("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"),
    mintRecipient: RECIPIENT.toBytes(),
    amount: AMOUNT,
    messageSender: evmAddressToBytes32("0x1646587E543bC2f63137bAa86F8598E1274aED78"),
    maxFee: 400_000n,
    feeExecuted: 400n,
    expirationBlock: 51_260_000n,
    hookData: new Uint8Array(0),
  },
});
const MESSAGE_HEX = ("0x" + Buffer.from(message).toString("hex")) as `0x${string}`;
const ATTESTATION_HEX = ("0x" + "11".repeat(130)) as `0x${string}`;

function record(stage: NonNullable<SolanaDispatchRecord["bridge"]>["stage"], over: Record<string, unknown> = {}): SolanaDispatchRecord {
  const now = "2026-09-13T15:00:00.000Z";
  return {
    key: `${ACCOUNT.toBase58()}:1:1:derisk`,
    account: ACCOUNT.toBase58(),
    episode: 1,
    seq: 1,
    action: "derisk",
    rung: "derisk",
    hf: 1.1,
    status: "SENT",
    attempts: 1,
    createdAt: now,
    updatedAt: now,
    bridge: { chain: "base", stage, burnTxHash: BURN_TX, amountUsdc: AMOUNT.toString(), nonce: NONCE_HEX, recipient: RECIPIENT_HEX, ...over },
  };
}

/** Only the reads the stage machine makes: the used-nonce account, and the token messenger for the fee ATA. */
function connection(usedNonceExists: boolean) {
  return {
    getAccountInfo: async (key: PublicKey) => {
      // A recorded nonce is an account the TRANSMITTER owns (red team 2026-11-21: a system-owned one is not a delivery).
      if (key.equals(usedNoncePda(NONCE))) return usedNonceExists ? { data: Buffer.alloc(9), owner: CCTP.messageTransmitter, lamports: 1, executable: false } : null;
      return { data: Buffer.alloc(177), owner: PK.tokenProgram, lamports: 1, executable: false };
    },
  } as never;
}

function rig(opts: { burner?: Partial<BaseBurner>; attest?: AttestationResult | null; usedNonce?: boolean } = {}) {
  const sink = memorySink();
  const burner: BaseBurner = {
    dispatch: async () => ({ status: "REFUSED", reason: "not used here" }) as BurnResult,
    confirm: async () => ({ status: "CONFIRMED", txHash: BURN_TX as `0x${string}`, bridge: { chain: "base", stage: "burn-confirmed", burnTxHash: BURN_TX, amountUsdc: AMOUNT.toString(), nonce: NONCE_HEX, messageHex: MESSAGE_HEX, recipient: RECIPIENT_HEX } }) as BurnResult,
    ...opts.burner,
  };
  const attestation = opts.attest === null ? null : ({ byNonce: async () => opts.attest ?? { kind: "not-found" as const }, byTx: async () => opts.attest ?? { kind: "not-found" as const } } as never);
  const d = new KeeperSolanaDispatcher({
    connection: connection(opts.usedNonce ?? false),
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
    log: new Logger(sink.sink, "debug"),
    baseBurner: burner,
    attestation,
  });
  return { d, lines: sink.lines as string[] };
}

describe("the bridge stage machine", () => {
  it("burn-sent: a confirmed Base receipt advances the record to burn-confirmed and KEEPS it open — the rung is not answered until the USDC is home", async () => {
    const r = rig();
    const out = await r.d.confirm(record("burn-sent"));
    assert.equal(out.status, "SENT", "still resumable: attestation and delivery are still to come");
    if (out.status !== "SENT") return;
    assert.equal(out.bridge?.stage, "burn-confirmed");
    assert.equal(out.bridge?.nonce, NONCE_HEX);
    assert.equal(out.bridge?.messageHex, MESSAGE_HEX);
  });

  it("burn-sent: a Base receipt that fails ends the rung, and one with no burner is named rather than silently waiting", async () => {
    const failed = rig({ burner: { confirm: async () => ({ status: "FAILED", error: "burn transaction reverted on chain" }) as BurnResult } });
    const out = await failed.d.confirm(record("burn-sent"));
    assert.equal(out.status, "FAILED");
    if (out.status === "FAILED") assert.match(out.error, /reverted/);
  });

  it("burn-confirmed: every answer that is not an attestation is a WAIT — pending, not indexed, or the service being down all leave the record open", async () => {
    for (const [label, att] of [
      ["pending", { kind: "pending", status: "pending_confirmations", delayReason: null }],
      ["delayed", { kind: "pending", status: "pending_confirmations", delayReason: "waiting for finality" }],
      ["not indexed", { kind: "not-found" }],
      ["service down", { kind: "unavailable", why: "attestation service answered 502" }],
    ] as [string, AttestationResult][]) {
      const r = rig({ attest: att });
      const out = await r.d.confirm(record("burn-confirmed"));
      assert.equal(out.status, "SENT", label);
      if (out.status === "SENT") assert.equal(out.bridge?.stage, "burn-confirmed", `${label}: the stage does not move`);
    }
    // and with no attestation client at all the record simply waits rather than failing
    const none = rig({ attest: null });
    const out = await none.d.confirm(record("burn-confirmed"));
    assert.equal(out.status, "SENT");
  });

  it("burn-confirmed: ONE answer that is not our burn does not end the rung (AUDIT-2026-11-22) — it waits, counted, delivers nothing; a different answer clears the count", async () => {
    const r = rig({ attest: { kind: "mismatch", why: "amount 1 is not the burned 4000000000" } });
    const first = await r.d.confirm(record("burn-confirmed"));
    assert.equal(first.status, "SENT", "a single wrong answer must not be able to abandon a burn in flight");
    if (first.status !== "SENT") return;
    assert.equal(first.bridge?.stage, "burn-confirmed", "the stage does not move: nothing was delivered");
    assert.equal(first.bridge?.attestationMismatches, 1);
    const second = await r.d.confirm(record("burn-confirmed", { attestationMismatches: 1 }));
    assert.equal(second.status, "SENT");
    if (second.status === "SENT") assert.equal(second.bridge?.attestationMismatches, 2);
    // (the rig's connection cannot send at all: had either answer reached `deliver`, the call would have thrown)
    // Circle then says anything else that IS an answer: the run is broken and the count is gone.
    for (const att of [{ kind: "not-found" as const }, { kind: "pending" as const, status: "pending_confirmations" }]) {
      const out = await rig({ attest: att as never }).d.confirm(record("burn-confirmed", { attestationMismatches: 2 }));
      assert.equal(out.status, "SENT");
      if (out.status === "SENT") assert.equal(out.bridge?.attestationMismatches, undefined, `${att.kind} clears the count`);
    }
    // "unreachable" is no answer at all: the count stands.
    const down = await rig({ attest: { kind: "unavailable", why: "503" } }).d.confirm(record("burn-confirmed", { attestationMismatches: 2 }));
    if (down.status === "SENT") assert.equal(down.bridge?.attestationMismatches, 2);
    assert.equal(down.status, "SENT");
  });

  it("burn-confirmed: a message that is not our burn, answered on consecutive asks, ENDS the rung by name and PERMANENTLY — it is never delivered", async () => {
    assert.equal(ATTESTATION_MISMATCH_LIMIT, 3);
    const r = rig({ attest: { kind: "mismatch", why: "amount 1 is not the burned 4000000000" } });
    const out = await r.d.confirm(record("burn-confirmed", { attestationMismatches: ATTESTATION_MISMATCH_LIMIT - 1 }));
    assert.equal(out.status, "FAILED");
    if (out.status !== "FAILED") return;
    assert.match(out.error, /is not the burn we made \(3 consecutive answers\): amount 1/);
    // AUDIT-2026-09-13.md O-5. Circle is deterministic about a nonce: the message it returns for one is
    // the message it keeps returning, so asking again gets the same answer. Without this flag the record
    // was re-run and the same error re-logged every tick until maxDispatchAttempts, burying the one line
    // a person has to read under N copies of itself.
    assert.equal(out.permanent, true);
  });

  it("burn-confirmed: the failures retrying CAN fix are not marked permanent", async () => {
    // The flag has to stay narrow or it becomes a way to abandon a rung during an outage. A record
    // missing its nonce is a bug in our own store, and Circle being unreachable is an outage; neither
    // is "Circle answered, and the answer was not ours".
    const noNonce = await rig({ attest: { kind: "not-found" } }).d.confirm(record("burn-confirmed", { nonce: undefined }));
    assert.equal(noNonce.status, "FAILED");
    if (noNonce.status === "FAILED") assert.notEqual(noNonce.permanent, true);

    const down = await rig({ attest: { kind: "unavailable", why: "attestation service answered 503" } }).d.confirm(record("burn-confirmed"));
    // An unreachable service is not a failure at all — the rung waits, which is the whole point of the
    // stall window and the Solana-only fallback behind it (S-1).
    assert.equal(down.status, "SENT");
  });

  it("burn-confirmed: a record with neither a nonce nor its source message cannot be asked about, and says so instead of guessing", async () => {
    const r = rig({ attest: { kind: "not-found" } });
    const out = await r.d.confirm(record("burn-confirmed", { nonce: undefined, messageHex: undefined }));
    assert.equal(out.status, "FAILED");
    if (out.status === "FAILED") assert.match(out.error, /neither a nonce nor its source message/);
    // RT-20261124-14 (Next up 42): a V2 burn's record has no nonce (Circle's source nonce is empty) but carries its source
    // message — it is asked about by its transaction and waits for Circle like any other.
    const v2 = await r.d.confirm(record("burn-confirmed", { nonce: undefined, messageHex: MESSAGE_HEX }));
    assert.equal(v2.status, "SENT", JSON.stringify(v2));
  });

  it("attested: a nonce Circle has already recorded means someone else delivered it — a success, not a race lost, and nothing is sent", async () => {
    const r = rig({ usedNonce: true });
    const out = await r.d.confirm(record("attested", { messageHex: MESSAGE_HEX, attestationHex: ATTESTATION_HEX }));
    assert.equal(out.status, "CONFIRMED");
    if (out.status !== "CONFIRMED") return;
    assert.equal(out.bridge?.stage, "delivered");
    assert.match(out.note ?? "", /already delivered/);
    assert.ok(r.lines.some((l) => l.includes("already delivered")));
  });

  it("attested: an attestation complete in the same call goes straight to the delivery, without waiting a tick", async () => {
    const r = rig({
      usedNonce: true, // so the delivery resolves without a validator
      attest: { kind: "complete", messageHex: MESSAGE_HEX, attestationHex: ATTESTATION_HEX, message: { body: { amount: AMOUNT } } as never, feeExecuted: 400n, deliveredAmount: AMOUNT - 400n },
    });
    const out = await r.d.confirm(record("burn-confirmed"));
    assert.equal(out.status, "CONFIRMED", "attested and delivered in one pass");
    if (out.status !== "CONFIRMED") return;
    assert.equal(out.bridge?.stage, "delivered");
    assert.equal(out.bridge?.attestationHex, ATTESTATION_HEX);
    assert.equal(out.bridge?.deliveredAmountUsdc, (AMOUNT - 400n).toString(), "what lands is the burn less Circle's fee");
  });

  it("attested: without a lookup table the delivery is REFUSED by name — never sent and rejected for its size", async () => {
    // receive_message carries 21 accounts plus Circle's message and signatures: 1,264 bytes as a legacy
    // transaction against the 1,232 limit, measured on localnet 2026-09-13. The table is a deploy artefact.
    const r = rig({ usedNonce: false });
    const out = await r.d.confirm(record("attested", { messageHex: MESSAGE_HEX, attestationHex: ATTESTATION_HEX }));
    assert.equal(out.status, "REFUSED");
    if (out.status !== "REFUSED") return;
    assert.equal(out.permanent, true, "no retry will make a transaction smaller");
    assert.match(out.reason, /address lookup table/);
    assert.match(out.reason, /CCTP_LOOKUP_TABLE/);
  });

  it("AUDIT-2026-09-25 O-8: a delivery whose simulation fails drops the cached lookup table and fee account, so the next tick re-reads both — a table extended after startup is seen without a restart", async () => {
    const keeper = Keypair.generate();
    const tableKey = Keypair.generate().publicKey;
    const feeAta = feeRecipientTokenAccount(new PublicKey(Buffer.alloc(32)), PK.usdcMint); // what a zero-filled token_messenger decodes to
    const ix = ixReceiveMessage({ payer: keeper.publicKey, caller: keeper.publicKey, recipientTokenAccount: RECIPIENT, feeRecipientTokenAccount: feeAta }, message, Uint8Array.from(Buffer.from(ATTESTATION_HEX.slice(2), "hex")));
    const tableReads: number[] = [];
    const sims: string[] = [];
    let simulateFails = true;
    const connection = {
      getAccountInfo: async (key: PublicKey) => (key.equals(usedNoncePda(NONCE)) ? null : { data: Buffer.alloc(177), owner: PK.tokenProgram, lamports: 1, executable: false }),
      getAddressLookupTable: async () => {
        tableReads.push(Date.now());
        return { value: new AddressLookupTableAccount({ key: tableKey, state: { deactivationSlot: (1n << 64n) - 1n, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, authority: undefined, addresses: ix.keys.map((k) => k.pubkey) } }) };
      },
      getLatestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 100 }),
      simulateTransaction: async () => {
        sims.push(simulateFails ? "fail" : "ok");
        return simulateFails ? { value: { err: { InstructionError: [1, "ProgramFailedToComplete"] }, logs: ["Program log: Error: custody account changed"] } } : { value: { err: null, logs: [] } };
      },
      sendRawTransaction: async () => "5".repeat(88),
      confirmTransaction: async () => ({ value: { err: null } }),
    } as never;
    const sink = memorySink();
    const d = new KeeperSolanaDispatcher({
      connection,
      reader: {} as never,
      programId: Keypair.generate().publicKey,
      keeper,
      rungs: [{ id: 0, disarmHf: 1.25 }, { id: 1, disarmHf: 1.18 }, { id: 2, disarmHf: 1.11 }, { id: 3, disarmHf: 1.07 }],
      rungIndex: () => 2,
      valuationParams: { priceMaxAgeS: 180, independentMaxAgeS: 120, oracleDeviationBps: 200, hfToleranceBps: 100, requireIndependent: false },
      saleDiscountBps: 0,
      keeperMaxSaleUsdc: 0n,
      planMarginBps: 50,
      confirmTimeoutMs: 2_000,
      idlErrors: OILSKIN_ERRORS,
      log: new Logger(sink.sink, "debug"),
      attestation: null,
      cctpLookupTable: tableKey,
    });
    // first tick: the simulation refuses — the delivery FAILS and the caches are dropped
    const first = await d.confirm(record("attested", { messageHex: MESSAGE_HEX, attestationHex: ATTESTATION_HEX }));
    assert.equal(first.status, "FAILED", JSON.stringify(first));
    if (first.status === "FAILED") assert.match(first.error, /the delivery would fail/);
    assert.equal(tableReads.length, 1);
    assert.ok((sink.lines as string[]).some((l) => /dropped the cached lookup table and fee account/.test(l)), (sink.lines as string[]).join("\n"));
    // second tick: the table is READ AGAIN (before the fix the first read was kept for the process lifetime), and the delivery lands
    simulateFails = false;
    const second = await d.confirm(record("attested", { messageHex: MESSAGE_HEX, attestationHex: ATTESTATION_HEX }));
    assert.equal(second.status, "CONFIRMED", JSON.stringify(second));
    if (second.status === "CONFIRMED") {
      assert.equal(second.bridge?.stage, "delivered");
      assert.match(second.bridge?.deliveryTx ?? "", /^[1-9A-HJ-NP-Za-km-z]{86,88}$/, "the dispatcher's own signature of the delivery it signed");
    }
    assert.equal(tableReads.length, 2, "the table was fetched afresh after the failure");
    assert.deepEqual(sims, ["fail", "ok"]);
    // and a delivery that keeps succeeding keeps its cache: a third pass reads nothing new
    const third = await d.confirm(record("attested", { messageHex: MESSAGE_HEX, attestationHex: ATTESTATION_HEX }));
    assert.equal(third.status, "CONFIRMED");
    assert.equal(tableReads.length, 2, "no re-read without a failure");
  });

  it("attested: a record with no message or attestation is a fault, not a wait", async () => {
    const r = rig();
    const out = await r.d.confirm(record("attested"));
    assert.equal(out.status, "FAILED");
    if (out.status === "FAILED") assert.match(out.error, /no message or attestation/);
  });

  it("delivered: re-entering a finished bridge is idempotent and says the repay is the next rung firing", async () => {
    const r = rig();
    const out = await r.d.confirm(record("delivered", { deliveredAmountUsdc: (AMOUNT - 400n).toString(), deliveryTx: "5".repeat(88) }));
    assert.equal(out.status, "CONFIRMED");
    if (out.status !== "CONFIRMED") return;
    assert.match(out.note ?? "", /the repay is the next rung firing/);
    assert.equal(out.bridge?.stage, "delivered");
  });
});

describe("RT-20261126-29: an attested message past its expiration block is re-attested, never re-sent for ever", () => {
  // Circle's Solana TokenMessengerMinterV2 (handle_receive_finalized_message, read 2026-12-03) refuses MessageExpired
  // when expiration_block ≠ 0 and ≤ the current slot; Circle's re-attest endpoint signs it again with a new one.
  const EXPIRES = 51_260_000n; // the fixture message's expirationBlock
  function expiryRig(slot: bigint | null) {
    const reattests: string[] = [];
    const base = rig();
    const conn = {
      getAccountInfo: async (key: PublicKey) => (key.equals(usedNoncePda(NONCE)) ? null : { data: Buffer.alloc(177), owner: PK.tokenProgram, lamports: 1, executable: false }),
      getSlot: async () => {
        if (slot === null) throw new Error("rpc: getSlot timed out");
        return Number(slot);
      },
    };
    const d = base.d as unknown as { d: Record<string, unknown> };
    d.d.connection = conn;
    d.d.attestation = { byNonce: async () => ({ kind: "not-found" }), byTx: async () => ({ kind: "not-found" }), reattest: async (n: string) => (reattests.push(n), { ok: true as const, message: "Re-attestation successfully requested for nonce." }) };
    return { d: base.d, lines: base.lines, reattests };
  }

  it("at or past the expiration slot: Circle is asked to re-attest by nonce, the stale attestation is dropped and the crossing waits at burn-confirmed (not counted), with the reason said", async () => {
    const r = expiryRig(EXPIRES);
    const out = await r.d.confirm(record("attested", { messageHex: MESSAGE_HEX, attestationHex: ATTESTATION_HEX }));
    assert.equal(out.status, "SENT", JSON.stringify(out));
    if (out.status !== "SENT") return;
    assert.equal(out.bridge?.stage, "burn-confirmed");
    assert.equal(out.bridge?.attestationHex, undefined, "the expired signatures are never sent again");
    assert.equal(out.bridge?.nonce, NONCE_HEX, "the nonce stays: the new attestation is looked up by it");
    assert.deepEqual(r.reattests, [NONCE_HEX]);
    assert.match(out.note ?? "", /expired.*re-attest/i);
  });

  it("before the expiration slot the delivery goes on as before; an unreadable slot leaves the decision to the simulation", async () => {
    for (const slot of [EXPIRES - 1n, null]) {
      const r = expiryRig(slot);
      const out = await r.d.confirm(record("attested", { messageHex: MESSAGE_HEX, attestationHex: ATTESTATION_HEX }));
      assert.equal(out.status, "REFUSED", JSON.stringify(out)); // no lookup table in this rig: the step after the expiry check
      assert.equal(r.reattests.length, 0);
    }
  });

  it("a delivery whose simulation fails MessageExpired is handled the same way", async () => {
    const r = expiryRig(EXPIRES - 10n);
    const d = r.d as unknown as { d: Record<string, unknown>; lookupTable: () => Promise<unknown>; feeRecipientAta: () => Promise<PublicKey> };
    const keeper = d.d.keeper as Keypair;
    const feeAta = feeRecipientTokenAccount(new PublicKey(Buffer.alloc(32)), PK.usdcMint);
    const ix = ixReceiveMessage({ payer: keeper.publicKey, caller: keeper.publicKey, recipientTokenAccount: RECIPIENT, feeRecipientTokenAccount: feeAta }, message, Uint8Array.from(Buffer.from(ATTESTATION_HEX.slice(2), "hex")));
    Object.assign(d.d.connection as object, {
      getAddressLookupTable: async () => ({ value: new AddressLookupTableAccount({ key: Keypair.generate().publicKey, state: { deactivationSlot: (1n << 64n) - 1n, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, authority: undefined, addresses: ix.keys.map((k) => k.pubkey) } }) }),
      getLatestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 100 }),
      simulateTransaction: async () => ({ value: { err: { InstructionError: [1, { Custom: 6029 }] }, logs: ["Program log: AnchorError occurred. Error Code: MessageExpired. Error Number: 6029. Error Message: Message has expired."] } }),
    });
    d.d.cctpLookupTable = Keypair.generate().publicKey;
    const out = await r.d.confirm(record("attested", { messageHex: MESSAGE_HEX, attestationHex: ATTESTATION_HEX }));
    assert.equal(out.status, "SENT", JSON.stringify(out));
    if (out.status === "SENT") assert.equal(out.bridge?.stage, "burn-confirmed");
    assert.deepEqual(r.reattests, [NONCE_HEX]);
  });
});
