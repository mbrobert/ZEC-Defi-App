/**
 * Kamino oracles, from the keeper's side (RT-20261127-2). The ZCASH market's owner can move either reserve to
 * another Scope price account, or add a Pyth or Switchboard feed, with one `update_reserve_config`. The program
 * therefore takes, for each reserve's refresh, the oracle accounts that reserve's OWN config names
 * (`kamino::oracle_keys`), and the keeper reads them fresh: for its valuation (which Scope account and index the
 * ZEC price is at) and before each dispatch (which accounts `keeper_protect` must carry). The web has the same rule
 * in web/lib/solana/oracles.ts.
 *
 * Facts: docs/VERIFIED-SOLANA-FACTS.md Addendum 10 (klend-sdk 12.0.0).
 */
import type { Commitment, Connection, PublicKey } from "@solana/web3.js";
import { PK, oracleFieldsAt, oracleIsNone, type ReserveOracles, type ReserveView } from "./layouts.js";

/** Both reserves' oracle fields, read fresh. Throws on an unreadable reserve (the caller fails closed). */
export async function readReserveOracles(conn: Connection, commitment: Commitment = "confirmed"): Promise<ReserveOracles> {
  const [zecR, usdcR] = await conn.getMultipleAccountsInfo([PK.zecReserve, PK.usdcReserve], commitment);
  if (!zecR || !zecR.owner.equals(PK.klend)) throw new Error("the ZEC reserve could not be read for its oracles");
  if (!usdcR || !usdcR.owner.equals(PK.klend)) throw new Error("the USDC reserve could not be read for its oracles");
  return { zec: oracleFieldsAt(zecR.data), usdc: oracleFieldsAt(usdcR.data) };
}

/**
 * Where a reserve's Scope price is: the account its config names and its single-index chain. Throws, by name, when
 * the reserve has no Scope feed or prices from a multi-link chain — the keeper then values the account UNKNOWN
 * (fail closed; the program refuses a sale on the same two conditions).
 */
export function scopePriceSource(r: ReserveView, name: string): { feed: PublicKey; index: number } {
  if (oracleIsNone(r.scopePriceFeed)) throw new Error(`the ${name} reserve names no Scope price feed`);
  const [index, ...rest] = r.scopePriceChain;
  if (index === undefined || index === 0xffff || rest.some((x) => x !== 0xffff)) {
    throw new Error(`the ${name} reserve's Scope price chain is not a single index (${r.scopePriceChain.join(",")})`);
  }
  return { feed: r.scopePriceFeed, index };
}

/** Whether two reads of the oracle fields differ (the monitor alerts once per change). */
export function oraclesChanged(a: ReserveOracles | null, b: ReserveOracles): boolean {
  if (!a) return false;
  return [...a.zec, ...a.usdc].some((k, i) => !k.equals([...b.zec, ...b.usdc][i]!));
}
