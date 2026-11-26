/**
 * Kamino farms, from the owner's side (RT-20261124-27). When the ZCASH market's owner turns on a farm for a
 * reserve, every klend V2 call on that reserve must carry the farm accounts, or klend refuses it
 * (`FarmAccountsMissing`) and the position cannot be repaid, withdrawn or closed. The program now takes them in two
 * slot pairs — `zecFarm` (the ZEC reserve's collateral farm: deposit, withdraw, close) and `usdcFarm` (the USDC
 * reserve's debt farm: borrow, repay, close) — and checks them against the reserves' own fields before any klend
 * call. This module reads those fields FRESH before each transaction, builds the slot pair, and, when this
 * obligation's farm user state does not exist yet, klend's own permissionless `init_obligation_farms_for_reserve`,
 * sent first in its own transaction (the signer pays its rent). The program's deposit also creates the collateral
 * farm's user state itself when it has just re-created a closed obligation.
 *
 * Facts: docs/VERIFIED-SOLANA-FACTS.md Addendum 9 (klend-sdk 12.0.0): reserve `farm_collateral` at 64,
 * `farm_debt` at 96; user state PDA ["user", farm_state, obligation] under Kamino Farms; the init's discriminator,
 * accounts and `mode` (Collateral 0, Debt 1). "No farm" here = Anchor's optional None (this program's own id, read-only);
 * the program forwards klend's own "none" (klend's program id) to klend.
 */
import { Buffer } from "buffer";
import { PublicKey, TransactionInstruction, type AccountMeta, type Connection } from "@solana/web3.js";
import { lendingMarketAuthority, PK } from "./addresses";
import { RESERVE_LEN } from "./reads";

const RESERVE_FARM_COLLATERAL = 64;
const RESERVE_FARM_DEBT = 96;
const FARM_USER_SEED = new TextEncoder().encode("user");
/** sha256("global:init_obligation_farms_for_reserve")[0..8] — re-derived 2026-11-26, Addendum 9. */
const DISC_INIT_OBLIGATION_FARMS = new Uint8Array([136, 63, 15, 186, 211, 152, 168, 164]);
export const FARM_MODE = { collateral: 0, debt: 1 } as const;

/** One reserve's farm as this obligation meets it: none, or the farm with its user state (created or not). */
export type FarmSlot = { farm: null } | { farm: PublicKey; userState: PublicKey; userExists: boolean };
export interface ObligationFarms {
  /** The ZEC reserve's collateral farm. */
  zec: FarmSlot;
  /** The USDC reserve's debt farm. */
  usdc: FarmSlot;
}
/** No farm on either reserve (mainnet as read 2026-11-26, Addendum 9). Passing it while a farm IS on is refused by name. */
export const NO_FARMS: ObligationFarms = Object.freeze({ zec: { farm: null }, usdc: { farm: null } });

export class FarmReadError extends Error {
  constructor(what: string) {
    super(`Oilskin could not read the Kamino reserve's farm settings (${what}), so it cannot build a transaction Kamino would accept. Nothing was signed. Try again in a minute.`);
    this.name = "FarmReadError";
  }
}

export function farmUserStatePda(farm: PublicKey, obligation: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([FARM_USER_SEED, farm.toBytes(), obligation.toBytes()], PK.farms)[0];
}

/** The farm key at `offset` of a reserve's data; null for the default key (no farm). */
export function reserveFarmAt(data: Uint8Array, offset: number): PublicKey | null {
  if (data.length !== RESERVE_LEN) throw new FarmReadError(`a reserve of ${data.length} bytes`);
  const k = new PublicKey(data.subarray(offset, offset + 32));
  return k.equals(PublicKey.default) ? null : k;
}

/**
 * Both reserves' farms and, where there is one, whether THIS obligation's user state exists — read in one or two
 * `getMultipleAccountsInfo` calls at "confirmed", right before a transaction. Fails closed on any unreadable
 * reserve: a guess here is either a lock (no farm passed) or a refusal (a wrong one).
 */
export async function readObligationFarms(conn: Connection, obligation: PublicKey): Promise<ObligationFarms> {
  const [zecR, usdcR] = await conn.getMultipleAccountsInfo([PK.zecReserve, PK.usdcReserve], "confirmed");
  if (!zecR || !zecR.owner.equals(PK.klend)) throw new FarmReadError("the ZEC reserve");
  if (!usdcR || !usdcR.owner.equals(PK.klend)) throw new FarmReadError("the USDC reserve");
  const zecFarm = reserveFarmAt(zecR.data, RESERVE_FARM_COLLATERAL);
  const usdcFarm = reserveFarmAt(usdcR.data, RESERVE_FARM_DEBT);
  const users = [zecFarm, usdcFarm].map((f) => (f ? farmUserStatePda(f, obligation) : null));
  const want = users.filter((u): u is PublicKey => u !== null);
  const infos = want.length > 0 ? await conn.getMultipleAccountsInfo(want, "confirmed") : [];
  const exists = (u: PublicKey | null) => {
    if (!u) return false;
    const i = want.findIndex((x) => x.equals(u));
    const a = infos[i];
    return !!a && a.owner.equals(PK.farms) && a.data.length > 0;
  };
  const slot = (farm: PublicKey | null, user: PublicKey | null): FarmSlot => (farm && user ? { farm, userState: user, userExists: exists(user) } : { farm: null });
  return { zec: slot(zecFarm, users[0]!), usdc: slot(usdcFarm, users[1]!) };
}

/**
 * The program's `FarmPair` (farm_state, then user_state): the farm and its PDA, writable — or, for no farm, Anchor's
 * optional-account `None`: the CALLING program's own id, read-only, twice (the program forwards klend's "none").
 */
export function farmPairMetas(s: FarmSlot, program: PublicKey): AccountMeta[] {
  if (s.farm === null) return [{ pubkey: program, isSigner: false, isWritable: false }, { pubkey: program, isSigner: false, isWritable: false }];
  return [
    { pubkey: s.farm, isSigner: false, isWritable: true },
    { pubkey: s.userState, isSigner: false, isWritable: true },
  ];
}

/**
 * klend's `init_obligation_farms_for_reserve` for a slot whose user state does not exist yet; [] otherwise.
 * Permissionless: `payer` signs and pays the rent; the obligation's owner (the Account PDA) does not sign.
 */
export function initFarmIxs(s: FarmSlot, o: { payer: PublicKey; account: PublicKey; obligation: PublicKey; reserve: PublicKey; mode: number }): TransactionInstruction[] {
  if (s.farm === null || s.userExists) return [];
  return [
    new TransactionInstruction({
      programId: PK.klend,
      keys: [
        { pubkey: o.payer, isSigner: true, isWritable: true },
        { pubkey: o.account, isSigner: false, isWritable: false },
        { pubkey: o.obligation, isSigner: false, isWritable: true },
        { pubkey: lendingMarketAuthority(), isSigner: false, isWritable: false },
        { pubkey: o.reserve, isSigner: false, isWritable: true },
        { pubkey: s.farm, isSigner: false, isWritable: true },
        { pubkey: s.userState, isSigner: false, isWritable: true },
        { pubkey: PK.market, isSigner: false, isWritable: false },
        { pubkey: PK.farms, isSigner: false, isWritable: false },
        { pubkey: PK.rent, isSigner: false, isWritable: false },
        { pubkey: PK.systemProgram, isSigner: false, isWritable: false },
      ],
      data: Buffer.from([...DISC_INIT_OBLIGATION_FARMS, o.mode]),
    }),
  ];
}
