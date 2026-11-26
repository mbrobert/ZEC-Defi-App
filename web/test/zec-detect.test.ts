import { test } from "node:test";
import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";
import { ZEC_FORMS, ZEC_ORIGINS } from "@zyo/shared";
import {
  formatZecUnits,
  originViews,
  readCbZecUnits,
  readSolanaZecUnits,
  suggestedOrigin,
  type OriginView,
  type WalletReading,
  type ZecDetection,
} from "../lib/zecDetect";

const SOL_OWNER = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const BASE_OWNER = "0x1111111111111111111111111111111111111111";
const ZEC_MINT = ZEC_FORMS["zec-solana-bridged"].assetRef;
const CBZEC = ZEC_FORMS["cbzec-base"].assetRef;

const off: WalletReading = { state: "not-connected" };
const read = (units: bigint, address: string): WalletReading => ({ state: "read", units, address });
const det = (solana: WalletReading, base: WalletReading): ZecDetection => ({ solana, base });

test("nothing connected: every origin unchecked, in the question's own order, nothing suggested", () => {
  const v = originViews(det(off, off));
  assert.deepEqual(v.map((o) => o.origin), [...ZEC_ORIGINS]);
  assert.ok(v.every((o) => o.status === "unchecked"));
  assert.equal(suggestedOrigin(det(off, off)), null);
});

test("ZEC found on Solana moves Solana to the top and preselects it", () => {
  const d = det(read(1_240_000_000n, SOL_OWNER), off);
  const v = originViews(d);
  assert.equal(v[0].origin, "solana");
  assert.equal(v[0].status, "found");
  assert.equal(v[0].amount, "12.4");
  assert.equal(suggestedOrigin(d), "solana");
});

test("cbZEC found on Base is preselected while it is the only form found, even though it is switched off", () => {
  const d = det(off, read(50_000_000n, BASE_OWNER));
  assert.equal(ZEC_FORMS["cbzec-base"].enabled, false, "this test assumes cbZEC is still switched off");
  assert.equal(originViews(d)[0].origin, "base");
  assert.equal(originViews(d)[0].formEnabled, false);
  assert.equal(suggestedOrigin(d), "base");
});

test("both found: the form that can be used today comes first and is the suggestion", () => {
  const d = det(read(100_000_000n, SOL_OWNER), read(100_000_000n, BASE_OWNER));
  const v = originViews(d);
  assert.deepEqual(v.slice(0, 2).map((o) => o.origin), ["solana", "base"]);
  assert.equal(suggestedOrigin(d), "solana");
});

test("an empty wallet is listed last, not hidden: the holder may keep ZEC in another wallet", () => {
  const d = det(read(0n, SOL_OWNER), off);
  const v = originViews(d);
  assert.equal(v.length, ZEC_ORIGINS.length);
  assert.equal(v[v.length - 1].origin, "solana");
  assert.equal(v[v.length - 1].status, "empty");
  assert.equal(suggestedOrigin(d), null);
});

test("Zcash wallets and exchanges are never 'found' or 'empty': nothing here can read them", () => {
  for (const d of [det(read(5n, SOL_OWNER), read(5n, BASE_OWNER)), det(read(0n, SOL_OWNER), read(0n, BASE_OWNER))]) {
    for (const o of originViews(d).filter((x) => x.origin === "zcash-address" || x.origin === "exchange")) {
      assert.equal(o.status, "unchecked", o.origin);
    }
  }
});

test("a reading that failed or is not available in this build counts as unchecked, never as empty", () => {
  for (const r of [{ state: "error" }, { state: "loading" }, { state: "not-readable", why: "x" }] as WalletReading[]) {
    const views: OriginView[] = originViews(det(r, off));
    assert.equal(views.find((x) => x.origin === "solana")?.status, "unchecked", r.state);
  }
});

test("formatZecUnits is exact bigint arithmetic with trailing zeros trimmed", () => {
  assert.equal(formatZecUnits(0n, 8), "0");
  assert.equal(formatZecUnits(1n, 8), "0.00000001");
  assert.equal(formatZecUnits(1_240_000_000n, 8), "12.4");
  assert.equal(formatZecUnits(123_456_789_012_345_678n, 8), "1234567890.12345678");
});

test("Solana read: sums every token account of the pinned ZEC mint, and ignores any other mint the node returns", async () => {
  let asked: { owner: string; mint: string } | null = null;
  const acct = (mint: string, amount: string) => ({ account: { data: { parsed: { info: { mint, tokenAmount: { amount } } } } } });
  const conn = {
    async getParsedTokenAccountsByOwner(owner: PublicKey, filter: { mint: PublicKey }) {
      asked = { owner: owner.toBase58(), mint: filter.mint.toBase58() };
      return { value: [acct(ZEC_MINT, "100"), acct(ZEC_MINT, "23"), acct("So11111111111111111111111111111111111111112", "999999")] };
    },
  };
  const units = await readSolanaZecUnits(conn, new PublicKey(SOL_OWNER));
  assert.equal(units, 123n);
  assert.deepEqual(asked, { owner: SOL_OWNER, mint: ZEC_MINT });
});

test("Solana read: a malformed amount fails the read rather than counting as zero", async () => {
  const conn = { async getParsedTokenAccountsByOwner() { return { value: [{ account: { data: { parsed: { info: { mint: ZEC_MINT, tokenAmount: { amount: "12.5" } } } } } }] }; } };
  await assert.rejects(readSolanaZecUnits(conn, new PublicKey(SOL_OWNER)));
});

test("Base read: balanceOf on the pinned cbZEC address only, for the connected owner", async () => {
  let call: { address: string; functionName: string; args: readonly unknown[] } | null = null;
  const client = {
    async readContract(p: { address: string; functionName: string; args: readonly unknown[] }) {
      call = p;
      return 7n;
    },
  };
  assert.equal(await readCbZecUnits(client, BASE_OWNER), 7n);
  assert.equal(call!.address.toLowerCase(), CBZEC.toLowerCase());
  assert.equal(call!.functionName, "balanceOf");
  assert.deepEqual(call!.args, [BASE_OWNER]);
});

test("Base read: a non-bigint answer fails the read", async () => {
  const client = { async readContract() { return "7"; } };
  await assert.rejects(readCbZecUnits(client as never, BASE_OWNER));
});
