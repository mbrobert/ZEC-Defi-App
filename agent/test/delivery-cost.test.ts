/**
 * BACKLOG O-3 (2026-11-22): the keeper pays the CCTP delivery's Solana fee and the used-nonce account's rent for
 * the user. Accounting, not reimbursement — who bears it is the founder's decision. What these pin:
 *   • after a delivery confirms, what it cost the keeper is READ from the chain (getTransaction, v0) and
 *     persisted on the record's bridge as `deliveryCostLamports`, and the CONFIRMED note names it;
 *   • a transaction that cannot be read records NOTHING — never a guessed figure — and says so in the log;
 *   • the store refuses a malformed value and totals the kept records per account.
 * The lamport figures below are a mock's, not chain readings: nothing here depends on a real rent or fee.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AddressLookupTableAccount, Keypair, PublicKey } from "@solana/web3.js";
import { CCTP_DOMAINS, CCTP_V2_BASE, encodeCctpBurnMessageV2, evmAddressToBytes32 } from "@zyo/shared";
import { Logger, memorySink } from "../src/log.js";
import { KeeperSolanaDispatcher, type SolanaDispatchRecord } from "../src/solana/dispatcher.js";
import { PK, ata, OILSKIN_ERRORS } from "../src/solana/layouts.js";
import { CCTP, deliveryCostToPayer, feeRecipientTokenAccount, ixReceiveMessage, usedNoncePda } from "../src/solana/delivery.js";
import { KeeperStore, StoreError, emptyState, validateState } from "../src/store/keeperStore.js";

const ACCOUNT = Keypair.generate().publicKey;
const RECIPIENT = ata(ACCOUNT, PK.usdcMint);
const NONCE = new Uint8Array(32).fill(7);
const NONCE_HEX = "0x" + Buffer.from(NONCE).toString("hex");
const RECIPIENT_HEX = "0x" + Buffer.from(RECIPIENT.toBytes()).toString("hex");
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
const MESSAGE_HEX = "0x" + Buffer.from(message).toString("hex");
const ATTESTATION_HEX = "0x" + "11".repeat(130);

// A mock's numbers: a 5,000-lamport fee and 1,000,000 lamports of rent, so the two parts are told apart in the note.
const FEE = 5_000;
const RENT = 1_000_000;
const PRE = 50_000_000;

function record(stage: "attested" | "delivered", over: Record<string, unknown> = {}): SolanaDispatchRecord {
  const now = "2026-11-22T12:00:00.000Z";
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
    bridge: { chain: "base", stage, burnTxHash: BURN_TX, amountUsdc: AMOUNT.toString(), nonce: NONCE_HEX, recipient: RECIPIENT_HEX, messageHex: MESSAGE_HEX, attestationHex: ATTESTATION_HEX, ...over },
  };
}

type TxAnswer = "landed" | "null" | "throws" | "no-meta";

/** A connection on which a delivery simulates, sends and confirms; `getTransaction` answers as told. */
function rig(opts: { tx: TxAnswer; usedNonce?: boolean }) {
  const keeper = Keypair.generate();
  const tableKey = Keypair.generate().publicKey;
  const feeAta = feeRecipientTokenAccount(new PublicKey(Buffer.alloc(32)), PK.usdcMint);
  const ix = ixReceiveMessage({ payer: keeper.publicKey, caller: keeper.publicKey, recipientTokenAccount: RECIPIENT, feeRecipientTokenAccount: feeAta }, message, Uint8Array.from(Buffer.from(ATTESTATION_HEX.slice(2), "hex")));
  const txReads: { signature: string; opts: unknown }[] = [];
  const connection = {
    getAccountInfo: async (key: PublicKey) => {
      if (key.equals(usedNoncePda(NONCE))) return opts.usedNonce ? { data: Buffer.alloc(9), owner: CCTP.messageTransmitter, lamports: RENT, executable: false } : null;
      return { data: Buffer.alloc(177), owner: PK.tokenProgram, lamports: 1, executable: false };
    },
    getAddressLookupTable: async () => ({
      value: new AddressLookupTableAccount({ key: tableKey, state: { deactivationSlot: (1n << 64n) - 1n, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, authority: undefined, addresses: ix.keys.map((k) => k.pubkey) } }),
    }),
    getLatestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 100 }),
    simulateTransaction: async () => ({ value: { err: null, logs: [] } }),
    sendRawTransaction: async () => "5".repeat(88),
    confirmTransaction: async () => ({ value: { err: null } }),
    getTransaction: async (signature: string, o: unknown) => {
      txReads.push({ signature, opts: o });
      if (opts.tx === "throws") throw new Error("RPC 503");
      if (opts.tx === "null") return null;
      // The keeper is the fee payer, so it is static key 0; the used-nonce account is created (0 → RENT).
      const staticAccountKeys = [keeper.publicKey, usedNoncePda(NONCE), CCTP.messageTransmitter];
      return {
        slot: 1,
        transaction: { message: { staticAccountKeys }, signatures: [signature] },
        meta: opts.tx === "no-meta" ? null : { fee: FEE, err: null, preBalances: [PRE, 0, 1], postBalances: [PRE - FEE - RENT, RENT, 1] },
      };
    },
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
  return { d, keeper, txReads, lines: sink.lines as string[] };
}

describe("O-3: what a delivery cost the keeper", () => {
  it("a delivery that confirms has its cost READ from the chain (getTransaction, v0) and persisted on the bridge; the note names it, fee and rent apart", async () => {
    const r = rig({ tx: "landed" });
    const out = await r.d.confirm(record("attested"));
    assert.equal(out.status, "CONFIRMED", JSON.stringify(out));
    if (out.status !== "CONFIRMED") return;
    assert.equal(out.bridge?.stage, "delivered");
    assert.equal(out.bridge?.deliveryCostLamports, String(FEE + RENT), "fee plus the used-nonce rent, from the keeper's own balances");
    assert.match(out.note ?? "", new RegExp(`cost the keeper ${FEE + RENT} lamports \\(the fee ${FEE}, and ${RENT} more`));
    assert.equal(r.txReads.length, 1);
    assert.equal(r.txReads[0].signature, out.bridge?.deliveryTx, "the transaction read is the one the keeper signed");
    assert.equal((r.txReads[0].opts as { maxSupportedTransactionVersion?: number }).maxSupportedTransactionVersion, 0, "a v0 delivery cannot be read without it");
  });

  for (const [answer, why] of [
    ["null", /no transaction/],
    ["throws", /could not be read/],
    ["no-meta", /no metadata/],
  ] as const) {
    it(`a transaction that cannot be read (${answer}) records NOTHING and says the cost is unknown — the delivery still confirms`, async () => {
      const r = rig({ tx: answer });
      const out = await r.d.confirm(record("attested"));
      assert.equal(out.status, "CONFIRMED", JSON.stringify(out));
      if (out.status !== "CONFIRMED") return;
      assert.equal(out.bridge?.stage, "delivered");
      assert.equal(out.bridge?.deliveryCostLamports, undefined, "no figure is invented");
      assert.ok(!("deliveryCostLamports" in (out.bridge ?? {})), "the key is absent, not set to undefined");
      assert.match(out.note ?? "", /could not be read/);
      assert.ok(r.lines.some((l) => /delivery cost unknown/.test(l) && why.test(l)), r.lines.join("\n"));
    });
  }

  it("a delivery of ours sent on an earlier tick (deliveryTx on the record, its confirmation unseen) is costed when the next tick finds the nonce recorded", async () => {
    const r = rig({ tx: "landed", usedNonce: true });
    const out = await r.d.confirm(record("attested", { deliveryTx: "4".repeat(88) }));
    assert.equal(out.status, "CONFIRMED");
    if (out.status !== "CONFIRMED") return;
    assert.equal(out.bridge?.stage, "delivered");
    assert.equal(r.txReads[0]?.signature, "4".repeat(88));
    assert.equal(out.bridge?.deliveryCostLamports, String(FEE + RENT));
    assert.match(out.note ?? "", /already delivered.*cost the keeper/);
  });

  it("a nonce recorded with no delivery of the keeper's on the record is NOT recorded as zero — a crash after a send leaves none either; it is unknown", async () => {
    const r = rig({ tx: "landed", usedNonce: true });
    const out = await r.d.confirm(record("attested"));
    assert.equal(out.status, "CONFIRMED");
    if (out.status !== "CONFIRMED") return;
    assert.equal(out.bridge?.deliveryCostLamports, undefined);
    assert.equal(r.txReads.length, 0, "nothing to read");
    assert.match(out.note ?? "", /cost the keeper is unknown/);
  });

  it("the pure reader: the keeper's balance drop, located by its key; null with a reason for a payer it cannot find or a drop below the fee", () => {
    const k = Keypair.generate().publicKey;
    const other = Keypair.generate().publicKey;
    const tx = (pre: number[], post: number[], keys = [other, k]) => ({ meta: { fee: FEE, preBalances: pre, postBalances: post }, transaction: { message: { staticAccountKeys: keys } } });
    assert.deepEqual(deliveryCostToPayer(tx([1, PRE], [1, PRE - FEE - RENT]), k), { lamports: BigInt(FEE + RENT), feeLamports: BigInt(FEE) });
    assert.equal(deliveryCostToPayer(tx([1, PRE], [1, PRE - FEE]), k).lamports, BigInt(FEE), "no account created: the fee alone");
    assert.equal(deliveryCostToPayer(tx([1, PRE], [1, PRE - FEE - RENT]), Keypair.generate().publicKey).lamports, null);
    assert.equal(deliveryCostToPayer(tx([1, PRE], [1, PRE - 1]), k).lamports, null, "a drop below the fee is not a figure");
    assert.equal(deliveryCostToPayer(tx([1], [1]), k).lamports, null, "a missing balance");
    assert.equal(deliveryCostToPayer(null, k).lamports, null);
  });
});

describe("O-3: the store", () => {
  const ACC = ("0x" + "a1".repeat(20)) as `0x${string}`;
  const H32 = "0x" + "cd".repeat(32);
  const doc = (bridgeOver: Record<string, unknown>) => ({
    ...(emptyState() as unknown as Record<string, unknown>),
    counters: { tick: 0, episode: 5, dispatchSeq: 5 },
    accounts: [],
    dispatches: [{ key: `${ACC}:1:1:repay`, account: ACC, episode: 1, seq: 1, action: "repay", rung: "repay", hf: 1.2, status: "CONFIRMED", attempts: 1, createdAt: "x", updatedAt: "x", bridge: { chain: "base", stage: "delivered", burnTxHash: H32, amountUsdc: "1000", nonce: H32, recipient: H32, ...bridgeOver } }],
  });

  it("refuses a malformed deliveryCostLamports — negative, fractional, exponent, hex, a number, leading zeros, past u64 — and accepts a decimal string", () => {
    for (const bad of ["-1", "1.5", "1e9", "0x10", "", " 5", "007", 5005000, "18446744073709551616", "123456789012345678901"]) {
      assert.throws(() => validateState(doc({ deliveryCostLamports: bad })), (e: unknown) => e instanceof StoreError && /deliveryCostLamports/.test((e as Error).message), `accepted ${JSON.stringify(bad)}`);
    }
    for (const good of ["0", "1005000", "18446744073709551615"]) validateState(doc({ deliveryCostLamports: good }));
  });

  let dir: string;
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "o3-store-"));
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("totals the delivered records' costs per account, counting the unknown ones beside the sum rather than guessing them", async () => {
    const B = ("0x" + "b2".repeat(20)) as `0x${string}`;
    const s = new KeeperStore(join(dir, "s.json"));
    await s.open();
    const rec = (account: `0x${string}`, seq: number, stage: string, cost?: string) => ({
      key: `${account}:1:${seq}:repay`, account, episode: 1, seq, action: "repay" as const, rung: "repay", hf: 1.2, status: "CONFIRMED" as const, attempts: 1, createdAt: "x", updatedAt: "x",
      bridge: { chain: "base" as const, stage: stage as "delivered", burnTxHash: H32, amountUsdc: "1000", ...(cost !== undefined ? { deliveryCostLamports: cost } : {}) },
    });
    await s.mutate((st) => {
      st.counters.episode = 5;
      st.counters.dispatchSeq = 9;
      st.dispatches.push(rec(ACC, 1, "delivered", "1005000"), rec(ACC, 2, "delivered", "1005000"), rec(ACC, 3, "delivered"), rec(ACC, 4, "attested"), rec(B, 5, "delivered", "0"));
    });
    const all = s.deliveryCosts();
    assert.deepEqual(all.find((x) => x.account === ACC), { account: ACC, lamports: 2_010_000n, costed: 2, unknown: 1 }, "an open crossing is not counted at all");
    assert.deepEqual(all.find((x) => x.account === B), { account: B, lamports: 0n, costed: 1, unknown: 0 });
    assert.deepEqual(s.deliveryCosts({ account: B }), [{ account: B, lamports: 0n, costed: 1, unknown: 0 }]);
    await s.close();
  });
});
