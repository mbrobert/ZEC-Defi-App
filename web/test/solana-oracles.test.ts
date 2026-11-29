// RT-20261127-2 (High), the owner's side: Kamino's market owner can move a ZCASH reserve to another Scope price
// account, or add a Pyth / Switchboard feed. The program then takes the oracle accounts each reserve's OWN config
// names, so the owner's deposit, borrow, repay, withdraw and close must carry them — read fresh from the reserves —
// or the owner's exits are refused from this website the day Kamino moves a feed. Facts: VERIFIED-SOLANA-FACTS
// Addendum 10 (offsets: Scope feed 5112, chain 5144, Switchboard 5160 / 5192, Pyth 5224).
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, type TransactionInstruction } from "@solana/web3.js";
import { OILSKIN_SOLANA_IDL } from "../lib/solana/idl.generated";
import { PK } from "../lib/solana/addresses";
import { ixBorrow, ixClosePosition, ixDeposit, ixRepay, ixWithdraw } from "../lib/solana/instructions";
import { NULL_ORACLE, oracleAccounts, readReserveOracles } from "../lib/solana/oracles";
import { RESERVE_LEN, readZecScopePrice, scopeSourceAt } from "../lib/solana/reads";
import { SNAPSHOT_SCOPE_FEED, TODAY_ORACLES } from "./solanaOraclesFixture";

const MOVED_FEED = new PublicKey("3NJYftD5sjVfxSnUdZ1wVML8f3aC6mp1CXCL6L7TnU8C"); // the second Scope feed (Addendum 10)
const SCOPE_PRICES_LEN = 28_712;

/** A reserve's bytes with only the oracle fields set (the rest is irrelevant to these reads). */
function reserveBytes(o: { scope: PublicKey; chain: number[]; pyth?: PublicKey; sbPrice?: PublicKey; sbTwap?: PublicKey }): Uint8Array {
  const b = new Uint8Array(RESERVE_LEN);
  b.set(o.scope.toBytes(), 5112);
  const dv = new DataView(b.buffer);
  o.chain.forEach((x, i) => dv.setUint16(5144 + 2 * i, x, true));
  b.set((o.sbPrice ?? NULL_ORACLE).toBytes(), 5160);
  b.set((o.sbTwap ?? NULL_ORACLE).toBytes(), 5192);
  b.set((o.pyth ?? NULL_ORACLE).toBytes(), 5224);
  return b;
}
const single = (i: number) => [i, 0xffff, 0xffff, 0xffff];

const k = { program: Keypair.generate().publicKey, owner: Keypair.generate().publicKey, account: Keypair.generate().publicKey };
const none = { farm: null } as const;
const slotOf = (name: string, ix: TransactionInstruction) => {
  const accounts = (OILSKIN_SOLANA_IDL.instructions as unknown as Record<string, { accounts: readonly { name: string }[] }>)[name]!.accounts;
  const i = accounts.findIndex((a) => a.name === "kamino.scope_prices");
  assert.ok(i >= 0, `${name} has kamino.scope_prices`);
  return { scope: ix.keys[i]!, extra: ix.keys.slice(accounts.length) };
};

test("RT-20261127-2: with the ZEC reserve moved to another feed, every owner instruction carries it, and the USDC reserve's feed rides after the named accounts", async () => {
  const conn = {
    getMultipleAccountsInfo: async (keys: PublicKey[]) =>
      keys.map((key) => ({ owner: PK.klend, data: key.equals(PK.zecReserve) ? reserveBytes({ scope: MOVED_FEED, chain: single(431) }) : reserveBytes({ scope: SNAPSHOT_SCOPE_FEED, chain: single(13) }) })),
  };
  const oracles = await readReserveOracles(conn as never);
  const cases: [string, TransactionInstruction][] = [
    ["deposit", ixDeposit(k, 1n, none, oracles)],
    ["borrow", ixBorrow(k, 1n, 1n, none, oracles)],
    ["repay", ixRepay(k, 1n, none, oracles)],
    ["withdraw", ixWithdraw(k, 1n, none, oracles)],
    ["close_position", ixClosePosition(k, { zec: none, usdc: none }, oracles)],
  ];
  for (const [name, ix] of cases) {
    const { scope, extra } = slotOf(name, ix);
    assert.equal(scope.pubkey.toBase58(), MOVED_FEED.toBase58(), `${name}: kamino.scope_prices is the feed the ZEC reserve names`);
    assert.deepEqual(extra.map((m) => [m.pubkey.toBase58(), m.isWritable, m.isSigner]), [[SNAPSHOT_SCOPE_FEED.toBase58(), false, false]], `${name}: the USDC reserve's own feed, read-only, after the IDL's accounts`);
  }
});

test("RT-20261127-2: today's shape (one feed, no Pyth or Switchboard) adds no account, and a configured Pyth feed is carried", () => {
  const { scope, extra } = slotOf("repay", ixRepay(k, 1n, none, TODAY_ORACLES));
  assert.equal(scope.pubkey.toBase58(), SNAPSHOT_SCOPE_FEED.toBase58());
  assert.equal(extra.length, 0, "no remaining account today: the transaction size is unchanged");
  const pyth = Keypair.generate().publicKey;
  const withPyth = { zec: TODAY_ORACLES.zec, usdc: [pyth, NULL_ORACLE, PublicKey.default, SNAPSHOT_SCOPE_FEED] as typeof TODAY_ORACLES.usdc };
  assert.deepEqual(oracleAccounts(withPyth).remaining.map((m) => m.pubkey.toBase58()), [pyth.toBase58()]);
});

test("RT-20261127-2: the chain price cross-check reads the feed and index the ZEC reserve names", async () => {
  const feed = new Uint8Array(SCOPE_PRICES_LEN);
  const dv = new DataView(feed.buffer);
  const o = 40 + 56 * 431;
  dv.setBigUint64(o, 123_456_789n, true); // value
  dv.setBigUint64(o + 8, 5n, true); // exp → $1,234.56789
  dv.setBigUint64(o + 24, 1_790_000_000n, true); // unix timestamp
  const conn = {
    getAccountInfo: async (key: PublicKey) => {
      if (key.equals(PK.zecReserve)) return { owner: PK.klend, data: reserveBytes({ scope: MOVED_FEED, chain: single(431) }) };
      if (key.equals(MOVED_FEED)) return { owner: PK.scope, data: feed };
      return null; // shared's dated feed is not where this reserve prices any more
    },
  };
  const p = await readZecScopePrice(conn as never);
  assert.ok(p, "the price is read from the moved feed");
  assert.equal(p!.priceUsd, 1234.56789);
  // a reserve with no Scope feed, or a multi-link chain, gives no second source (null), never shared's constant
  assert.equal(scopeSourceAt(reserveBytes({ scope: NULL_ORACLE, chain: single(430) })), null);
  assert.equal(scopeSourceAt(reserveBytes({ scope: MOVED_FEED, chain: [430, 13, 0xffff, 0xffff] })), null);
});
