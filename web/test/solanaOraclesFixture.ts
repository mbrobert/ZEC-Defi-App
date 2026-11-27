// Test-only: today's mainnet oracle shape for the ZCASH reserves (VERIFIED-SOLANA-FACTS Addendum 10: both reserves
// name shared's dated Scope feed; Pyth and Switchboard unset). Never used by lib/: the builders take the oracles
// read fresh from the reserves (lib/solana/oracles.ts, RT-20261127-2).
import { PublicKey } from "@solana/web3.js";
import { KAMINO_ZCASH_MARKET } from "@zyo/shared";
import { NULL_ORACLE, type OracleFields, type ReserveOracles } from "../lib/solana/oracles";

export const SNAPSHOT_SCOPE_FEED = new PublicKey(KAMINO_ZCASH_MARKET.scopeOraclePrices);
const today: OracleFields = [NULL_ORACLE, NULL_ORACLE, NULL_ORACLE, SNAPSHOT_SCOPE_FEED];
export const TODAY_ORACLES: ReserveOracles = { zec: today, usdc: today };
