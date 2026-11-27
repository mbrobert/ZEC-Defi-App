// RT-20261127-2 (High), the keeper's side: Kamino's market owner can move a ZCASH reserve to another Scope price
// account (or index), or add a Pyth / Switchboard feed. The keeper must read the price from, refresh with, and pass
// to keeper_protect the oracle accounts each reserve's OWN config names — never shared's dated constant.
// Facts: docs/VERIFIED-SOLANA-FACTS.md Addendum 10; the bytes are the 2026-09-12 mainnet capture, patched.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PublicKey, type Transaction } from "@solana/web3.js";
import { KAMINO_ZCASH_MARKET } from "@zyo/shared";
import { NULL_ORACLE, PK, ixKeeperProtect, oracleAccounts, oracleFieldsAt, type OracleFields, type UserAccountView } from "../src/solana/layouts.js";
import { readReserveOracles, scopePriceSource } from "../src/solana/oracles.js";
import { decodeReserve } from "../src/solana/layouts.js";
import { SolanaReader } from "../src/solana/reader.js";

const fixture = JSON.parse(readFileSync(new URL("../../test/fixtures/solana/mainnet-2026-09-12.json", import.meta.url), "utf8"));
const bytes = (k: string) => Buffer.from(fixture.accounts[k].dataBase64, "base64");
const OLD_FEED = new PublicKey(KAMINO_ZCASH_MARKET.scopeOraclePrices);
const MOVED_FEED = new PublicKey("3NJYftD5sjVfxSnUdZ1wVML8f3aC6mp1CXCL6L7TnU8C"); // the second Scope feed (Addendum 10)
const MOVED_INDEX = 431;

/** The ZEC reserve after `update_reserve_config(UpdateScopePriceFeed)` + `UpdateTokenInfoScopeChain`. */
function movedZecReserve(): Buffer {
  const b = bytes("zecReserve");
  MOVED_FEED.toBuffer().copy(b, 5112);
  b.writeUInt16LE(MOVED_INDEX, 5144);
  return b;
}
/** The moved feed: the capture's OraclePrices with a distinct price at the moved index. */
function movedFeedData(): Buffer {
  const b = bytes("scopePrices");
  const o = 40 + 56 * MOVED_INDEX;
  b.writeBigUInt64LE(123_456_789n, o); // value
  b.writeBigUInt64LE(5n, o + 8); // exp → $1,234.56789
  return b;
}

test("RT-20261127-2: the reader prices ZEC from the feed and index the reserve names, and refreshes with them", async () => {
  const zec = movedZecReserve();
  const usdc = bytes("usdcReserve");
  let simulated: Transaction | null = null;
  const conn = {
    getMultipleAccountsInfo: async (keys: PublicKey[]) =>
      keys.map((k) => {
        if (k.equals(PK.zecReserve)) return { owner: PK.klend, data: zec };
        if (k.equals(PK.usdcReserve)) return { owner: PK.klend, data: usdc };
        if (k.equals(MOVED_FEED)) return { owner: PK.scope, data: movedFeedData() };
        if (k.equals(OLD_FEED)) return { owner: PK.scope, data: bytes("scopePrices") };
        return null; // no obligation yet, no token accounts
      }),
    simulateTransaction: async (tx: Transaction) => {
      simulated = tx;
      return { context: { slot: 1 }, value: { err: null, logs: [], accounts: [zec, usdc].map((d) => ({ data: [d.toString("base64"), "base64"] })) } };
    },
    getBlockTime: async () => 1_790_000_000,
  };
  const reader = new SolanaReader(conn as never, PublicKey.unique(), { deadlineMs: 5_000, independent: null });
  const snap = await reader.snapshot(PublicKey.unique(), {} as UserAccountView, PublicKey.unique());

  assert.equal(snap.scopeZec.index, MOVED_INDEX, "the ZEC price comes from the reserve's own chain index, not 430");
  assert.equal(snap.scopeZec.value, 123_456_789n, "… in the account the reserve names, not shared's constant");
  assert.equal(snap.scopeUsdc.index, KAMINO_ZCASH_MARKET.reserves.USDC.scopePriceChain[0], "the USDC reserve still reads its own");
  assert.ok(simulated, "a refresh was simulated");
  const [zecRefresh, usdcRefresh] = (simulated as unknown as Transaction).instructions;
  assert.equal(zecRefresh!.keys[5]!.pubkey.toBase58(), MOVED_FEED.toBase58(), "the ZEC reserve is refreshed with its moved feed");
  assert.equal(usdcRefresh!.keys[5]!.pubkey.toBase58(), OLD_FEED.toBase58(), "the USDC reserve with its own");
  for (const ix of [zecRefresh!, usdcRefresh!]) for (const i of [2, 3, 4]) assert.equal(ix.keys[i]!.pubkey.toBase58(), PK.klend.toBase58(), "Pyth / Switchboard unset → klend's none");
});

test("RT-20261127-2: keeper_protect carries the ZEC reserve's feed in scope_prices and every other configured oracle after the named accounts", async () => {
  const zecR = movedZecReserve();
  const conn = { getMultipleAccountsInfo: async (keys: PublicKey[]) => keys.map((k) => ({ owner: PK.klend, data: k.equals(PK.zecReserve) ? zecR : bytes("usdcReserve") })) };
  const oracles = await readReserveOracles(conn as never);
  assert.equal(oracles.zec[3].toBase58(), MOVED_FEED.toBase58());
  assert.equal(oracles.usdc[3].toBase58(), OLD_FEED.toBase58());
  const { scopePrices, remaining } = oracleAccounts(oracles);
  assert.equal(scopePrices.toBase58(), MOVED_FEED.toBase58());
  assert.deepEqual(remaining.map((k) => k.toBase58()), [OLD_FEED.toBase58()], "the USDC reserve's feed rides as a remaining account");
  const k = PublicKey.unique();
  const ix = ixKeeperProtect({ program: k, keeper: k, account: k, grant: k, obligation: k, accountZec: k, accountUsdc: k, keeperUsdc: k, keeperZec: k, farms: { zec: { farm: null }, usdc: { farm: null } }, oracles }, 1, 1n, 0n, 0n);
  assert.equal(ix.keys[20]!.pubkey.toBase58(), MOVED_FEED.toBase58(), "kamino.scope_prices (index 20, verify-solana-idl pins the order)");
  const last = ix.keys[ix.keys.length - 1]!;
  assert.equal(last.pubkey.toBase58(), OLD_FEED.toBase58());
  assert.equal(last.isWritable || last.isSigner, false);
  // today's shape adds nothing: both reserves name one feed, Pyth and Switchboard are unset
  const today = { zec: oracleFieldsAt(bytes("zecReserve")), usdc: oracleFieldsAt(bytes("usdcReserve")) };
  assert.deepEqual(oracleAccounts(today), { scopePrices: OLD_FEED, remaining: [] });
});

test("RT-20261127-2: a reserve with no Scope feed or a multi-link chain is refused by name (the keeper values it UNKNOWN)", () => {
  const none = bytes("zecReserve");
  NULL_ORACLE.toBuffer().copy(none, 5112);
  assert.throws(() => scopePriceSource(decodeReserve(none), "ZEC"), /names no Scope price feed/);
  const twoLinks = bytes("zecReserve");
  twoLinks.writeUInt16LE(13, 5146);
  assert.throws(() => scopePriceSource(decodeReserve(twoLinks), "ZEC"), /not a single index/);
  assert.deepEqual(scopePriceSource(decodeReserve(bytes("zecReserve")), "ZEC").index, 430);
  // a configured Pyth price is carried too (fields order: Pyth, Switchboard price, Switchboard TWAP, Scope)
  const pyth = PublicKey.unique();
  const fields: OracleFields = [pyth, NULL_ORACLE, PublicKey.default, OLD_FEED];
  assert.deepEqual(oracleAccounts({ zec: fields, usdc: fields }).remaining.map((k) => k.toBase58()), [pyth.toBase58()]);
});
