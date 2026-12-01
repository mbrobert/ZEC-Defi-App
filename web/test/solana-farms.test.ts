/**
 * RT-20261124-27: the web's side of Kamino farms. The program checks the farm accounts; the web must READ them from
 * the reserves right before each transaction, pass klend's "none" when a reserve has no farm, pass the farm and
 * THIS obligation's user-state PDA (writable) when it has one, and send klend's permissionless
 * `init_obligation_farms_for_reserve` first, in its own transaction, when that user state does not exist yet.
 * A fake connection, no network.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, type Connection, type Transaction } from "@solana/web3.js";
import { accountPda, obligationPda, PK } from "../lib/solana/addresses";
import { FARM_MODE, farmPairMetas, farmUserStatePda, FarmReadError, initFarmIxs, readObligationFarms, reserveFarmAt } from "../lib/solana/farms";
import { RESERVE_LEN } from "../lib/solana/reads";
import { runSolanaOpen } from "../lib/solana/execute";
import { planSolanaOpen } from "../lib/solana/plan";
import { demoSolanaBorrow } from "../lib/solana/yield";
import { TODAY_ORACLES } from "./solanaOraclesFixture";

const PROGRAM = new PublicKey("11111111111111111111111111111112");

function reserve(collateralFarm: PublicKey | null, debtFarm: PublicKey | null): Uint8Array {
  const b = new Uint8Array(RESERVE_LEN);
  if (collateralFarm) b.set(collateralFarm.toBytes(), 64);
  if (debtFarm) b.set(debtFarm.toBytes(), 96);
  return b;
}
type Info = { owner: PublicKey; data: Uint8Array } | null;
function fakeConn(accounts: Map<string, Info>, sent?: Transaction[]): Connection {
  return {
    getMultipleAccountsInfo: async (keys: PublicKey[]) => keys.map((k) => accounts.get(k.toBase58()) ?? null),
    getLatestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 1 }),
    confirmTransaction: async () => ({ value: { err: null } }),
  } as unknown as Connection;
}

test("reserve farm fields: offset 64 is the collateral farm, 96 the debt farm; the default key reads as none", () => {
  const f = Keypair.generate().publicKey;
  assert.ok(reserveFarmAt(reserve(f, null), 64)!.equals(f));
  assert.equal(reserveFarmAt(reserve(f, null), 96), null);
  assert.throws(() => reserveFarmAt(new Uint8Array(100), 64), FarmReadError, "an unexpected reserve length fails closed");
});

test("the slot pair: the program's own id twice, read-only (Anchor's None), for no farm; the farm and THIS obligation's PDA, writable, for a farm", () => {
  const none = farmPairMetas({ farm: null }, PROGRAM);
  assert.ok(none.every((m) => m.pubkey.equals(PROGRAM) && !m.isWritable && !m.isSigner), "Anchor's optional None: the calling program's id, read-only");
  const farm = Keypair.generate().publicKey;
  const ob = Keypair.generate().publicKey;
  const user = farmUserStatePda(farm, ob);
  const [s, u] = farmPairMetas({ farm, userState: user, userExists: true }, PROGRAM);
  assert.ok(s!.pubkey.equals(farm) && s!.isWritable, "farm_state first, writable");
  assert.ok(u!.pubkey.equals(user) && u!.isWritable, "user_state second, writable");
  assert.ok(user.equals(PublicKey.findProgramAddressSync([new TextEncoder().encode("user"), farm.toBytes(), ob.toBytes()], PK.farms)[0]));
});

test("init_obligation_farms_for_reserve: klend's discriminator and mode; payer signs, the Account (owner) does not; 11 accounts in klend-sdk's order", () => {
  const farm = Keypair.generate().publicKey;
  const [payer, account, obligation] = [0, 1, 2].map(() => Keypair.generate().publicKey);
  const slot = { farm, userState: farmUserStatePda(farm, obligation!), userExists: false };
  const [ix] = initFarmIxs(slot, { payer: payer!, account: account!, obligation: obligation!, reserve: PK.usdcReserve, mode: FARM_MODE.debt });
  assert.ok(ix!.programId.equals(PK.klend));
  assert.deepEqual([...ix!.data], [136, 63, 15, 186, 211, 152, 168, 164, 1]);
  const keys = ix!.keys;
  assert.equal(keys.length, 11);
  assert.ok(keys[0]!.pubkey.equals(payer!) && keys[0]!.isSigner && keys[0]!.isWritable);
  assert.ok(keys[1]!.pubkey.equals(account!) && !keys[1]!.isSigner);
  assert.ok(keys[2]!.pubkey.equals(obligation!) && keys[2]!.isWritable);
  assert.ok(keys[4]!.pubkey.equals(PK.usdcReserve) && keys[5]!.pubkey.equals(farm) && keys[6]!.pubkey.equals(slot.userState));
  assert.ok(keys[8]!.pubkey.equals(PK.farms) && keys[9]!.pubkey.equals(PK.rent) && keys[10]!.pubkey.equals(PK.systemProgram));
  assert.equal(keys.filter((k) => k.isSigner).length, 1, "only the payer signs");
  // nothing to create: no farm, or the user state already exists
  assert.deepEqual(initFarmIxs({ farm: null }, { payer: payer!, account: account!, obligation: obligation!, reserve: PK.usdcReserve, mode: 1 }), []);
  assert.deepEqual(initFarmIxs({ ...slot, userExists: true }, { payer: payer!, account: account!, obligation: obligation!, reserve: PK.usdcReserve, mode: 1 }), []);
});

test("readObligationFarms: no farm, a farm whose user state is missing, one that exists; an unreadable reserve fails closed", async () => {
  const ob = Keypair.generate().publicKey;
  const cf = Keypair.generate().publicKey;
  const df = Keypair.generate().publicKey;
  const m = new Map<string, Info>([
    [PK.zecReserve.toBase58(), { owner: PK.klend, data: reserve(cf, null) }],
    [PK.usdcReserve.toBase58(), { owner: PK.klend, data: reserve(null, df) }],
    [farmUserStatePda(df, ob).toBase58(), { owner: PK.farms, data: new Uint8Array(8) }],
  ]);
  const f = await readObligationFarms(fakeConn(m), ob);
  assert.ok(f.zec.farm && f.zec.farm.equals(cf) && !f.zec.userExists, "collateral farm on, user state not created");
  assert.ok(f.usdc.farm && f.usdc.farm.equals(df) && f.usdc.userExists, "debt farm on, user state exists");
  // a user state at the right address that Farms does not own is NOT counted as created
  m.set(farmUserStatePda(df, ob).toBase58(), { owner: Keypair.generate().publicKey, data: new Uint8Array(8) });
  assert.equal(((await readObligationFarms(fakeConn(m), ob)).usdc as { userExists: boolean }).userExists, false);
  m.set(PK.zecReserve.toBase58(), null);
  await assert.rejects(readObligationFarms(fakeConn(m), ob), FarmReadError);
});

test("an open with both farms on and no user states yet: the deposit sends NO client init (the program creates the collateral state itself, which a reopened obligation needs); the borrow's debt init goes first, in its OWN transaction", async () => {
  const owner = Keypair.generate().publicKey;
  const account = accountPda(PROGRAM, owner);
  const obligation = obligationPda(account);
  const cf = Keypair.generate().publicKey;
  const df = Keypair.generate().publicKey;
  const m = new Map<string, Info>([
    [PK.zecReserve.toBase58(), { owner: PK.klend, data: reserve(cf, null) }],
    [PK.usdcReserve.toBase58(), { owner: PK.klend, data: reserve(null, df) }],
  ]);
  const sent: Transaction[] = [];
  const wallet = { publicKey: owner, sendTransaction: async (tx: Transaction) => (sent.push(tx), `sig${sent.length}`) };
  const plan = planSolanaOpen({ collateralZec: 1, entryHf: 1.55, view: demoSolanaBorrow() })!; // deposit and borrow
  assert.ok(plan.borrowUnits > 0n);
  const farms = await readObligationFarms(fakeConn(m), obligation); // as /solana/new reads them at signing
  await runSolanaOpen({ conn: fakeConn(m), wallet, programId: PROGRAM, account, keeper: null, plan, accountExists: true, nowS: Math.floor(Date.now() / 1000), emit: () => {}, farms, oracles: TODAY_ORACLES });
  const body = (tx: Transaction) => tx.instructions.filter((ix) => !ix.programId.equals(new PublicKey("ComputeBudget111111111111111111111111111111")));
  const sentBodies = sent.map(body);
  assert.equal(sentBodies.length, 3, "deposit, then the debt init's own transaction, then the borrow");
  const [dep, init, bor] = sentBodies as [typeof sentBodies[0], typeof sentBodies[0], typeof sentBodies[0]];
  assert.equal(dep.length, 1);
  assert.ok(dep[0]!.programId.equals(PROGRAM), "the deposit is the program's alone: no klend init before it");
  const dtail = dep[0]!.keys.slice(-2);
  assert.ok(dtail[0]!.pubkey.equals(cf) && dtail[1]!.pubkey.equals(farmUserStatePda(cf, obligation)), "the deposit carries the collateral farm and this obligation's user state");
  assert.equal(init.length, 1);
  assert.ok(init[0]!.programId.equals(PK.klend) && init[0]!.data[8] === FARM_MODE.debt, "the debt farm's init, alone");
  assert.equal(bor.length, 1);
  const btail = bor[0]!.keys.slice(-2);
  assert.ok(btail[0]!.pubkey.equals(df) && btail[1]!.pubkey.equals(farmUserStatePda(df, obligation)), "the borrow carries the debt farm and this obligation's user state");
});
