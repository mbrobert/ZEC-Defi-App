/**
 * Kamino oracles, from the owner's side (RT-20261127-2). Kamino's market owner can move either ZCASH reserve to
 * another Scope price account, or add a Pyth or Switchboard feed, with one `update_reserve_config`. Every program
 * instruction refreshes both reserves first, and the program now takes, for each reserve, the oracle accounts that
 * reserve's OWN config names (`kamino::oracle_keys`), found among `kamino.scope_prices` and the instruction's
 * remaining accounts. So the owner's deposit, borrow, repay, withdraw and close must carry them, read FRESH before
 * each transaction — a constant here would lock the owner's exits the day Kamino moves a feed. The keeper has the
 * same rule in agent/src/solana/oracles.ts.
 *
 * Facts: docs/VERIFIED-SOLANA-FACTS.md Addendum 10 (klend-sdk 12.0.0): reserve offsets Scope feed 5112, price
 * chain 5144, Switchboard price 5160, Switchboard TWAP 5192, Pyth 5224; "none" = `nu11…` or the zero key.
 */
import { PublicKey, type AccountMeta, type Connection } from "@solana/web3.js";
import { PK } from "./addresses";
import { RESERVE_LEN } from "./reads";

/** Kamino's "no oracle configured" (klend-sdk `NULL_PUBKEY`); the zero key means the same. */
export const NULL_ORACLE = new PublicKey("nu11111111111111111111111111111111111111111");
export const oracleIsNone = (k: PublicKey): boolean => k.equals(NULL_ORACLE) || k.equals(PublicKey.default);
/** One reserve's oracle fields in `refresh_reserve`'s slot order: Pyth, Switchboard price, Switchboard TWAP, Scope. */
export type OracleFields = [PublicKey, PublicKey, PublicKey, PublicKey];
export interface ReserveOracles {
  zec: OracleFields;
  usdc: OracleFields;
}

export class OracleReadError extends Error {
  constructor(what: string) {
    super(`${what} could not be read for its price oracles — nothing was signed; try again`);
    this.name = "OracleReadError";
  }
}

/** The four oracle fields straight from a reserve's bytes. Throws on a wrong length. */
export function oracleFieldsAt(data: Uint8Array): OracleFields {
  if (data.length !== RESERVE_LEN) throw new Error(`not a Reserve (${data.length} bytes)`);
  const at = (o: number) => new PublicKey(data.subarray(o, o + 32));
  return [at(5224), at(5160), at(5192), at(5112)];
}

/** Both reserves' oracle fields, read at "confirmed" right before a transaction. Fails closed on an unreadable reserve. */
export async function readReserveOracles(conn: Connection): Promise<ReserveOracles> {
  const [zecR, usdcR] = await conn.getMultipleAccountsInfo([PK.zecReserve, PK.usdcReserve], "confirmed");
  if (!zecR || !zecR.owner.equals(PK.klend)) throw new OracleReadError("the ZEC reserve");
  if (!usdcR || !usdcR.owner.equals(PK.klend)) throw new OracleReadError("the USDC reserve");
  return { zec: oracleFieldsAt(zecR.data), usdc: oracleFieldsAt(usdcR.data) };
}

/**
 * The program's oracle accounts for these fields: the ZEC reserve's Scope feed in `kamino.scope_prices` (else the
 * USDC reserve's, else klend's id as a placeholder), and every other configured oracle, once each, as a remaining
 * account (read-only). Today both reserves name one feed and nothing else, so there are no remaining accounts.
 */
export function oracleAccounts(o: ReserveOracles): { scopePrices: PublicKey; remaining: AccountMeta[] } {
  const [zecScope, usdcScope] = [o.zec[3], o.usdc[3]];
  const scopePrices = !oracleIsNone(zecScope) ? zecScope : !oracleIsNone(usdcScope) ? usdcScope : PK.klend;
  const keys: PublicKey[] = [];
  for (const k of [...o.zec, ...o.usdc]) {
    if (oracleIsNone(k) || k.equals(scopePrices) || keys.some((x) => x.equals(k))) continue;
    keys.push(k);
  }
  return { scopePrices, remaining: keys.map((pubkey) => ({ pubkey, isSigner: false, isWritable: false })) };
}

