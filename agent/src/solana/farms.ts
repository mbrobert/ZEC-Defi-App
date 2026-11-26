/**
 * Kamino farms, from the keeper's side (RT-20261124-27). When the ZCASH market's owner turns on a farm for a reserve,
 * klend's V2 repay and withdraw need the farm accounts or refuse (`FarmAccountsMissing`) — and the keeper's rungs are
 * exactly those calls. `keeper_protect` carries two slot pairs, `zec_farm` (the ZEC reserve's collateral farm) and
 * `usdc_farm` (the USDC reserve's debt farm); the program checks them against the reserves' own fields. The keeper
 * reads them FRESH before each dispatch and, when this obligation's user state does not exist yet, first sends klend's
 * permissionless `init_obligation_farms_for_reserve` in its own transaction (the keeper pays the rent; inlined, the
 * protect would pass the legacy size limit). The web has the same rule in web/lib/solana/farms.ts.
 *
 * Facts: docs/VERIFIED-SOLANA-FACTS.md Addendum 9 (klend-sdk 12.0.0).
 */
import { PublicKey, SYSVAR_RENT_PUBKEY, SystemProgram, TransactionInstruction, type AccountMeta, type Connection, type Commitment } from "@solana/web3.js";
import { PK, RESERVE_LEN, lendingMarketAuthority } from "./layouts.js";

const RESERVE_FARM_COLLATERAL = 64;
const RESERVE_FARM_DEBT = 96;
/** sha256("global:init_obligation_farms_for_reserve")[0..8] — Addendum 9. */
const DISC_INIT_OBLIGATION_FARMS = Buffer.from([136, 63, 15, 186, 211, 152, 168, 164]);
export const FARM_MODE = { collateral: 0, debt: 1 } as const;

export type FarmSlot = { farm: null } | { farm: PublicKey; userState: PublicKey; userExists: boolean };
export interface ObligationFarms {
  zec: FarmSlot;
  usdc: FarmSlot;
}
export const NO_FARMS: ObligationFarms = Object.freeze({ zec: { farm: null }, usdc: { farm: null } });

export function farmUserStatePda(farm: PublicKey, obligation: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from("user"), farm.toBuffer(), obligation.toBuffer()], PK.farms)[0];
}

/** The farm key at `offset` of a reserve's data; null for the default key. Throws on an unexpected length. */
export function reserveFarmAt(data: Uint8Array, offset: number): PublicKey | null {
  if (data.length !== RESERVE_LEN) throw new Error(`not a Reserve (${data.length} bytes)`);
  const k = new PublicKey(data.subarray(offset, offset + 32));
  return k.equals(PublicKey.default) ? null : k;
}

/** Both reserves' farms and whether this obligation's user states exist. Throws on an unreadable reserve. */
export async function readObligationFarms(conn: Connection, obligation: PublicKey, commitment: Commitment = "confirmed"): Promise<ObligationFarms> {
  const [zecR, usdcR] = await conn.getMultipleAccountsInfo([PK.zecReserve, PK.usdcReserve], commitment);
  if (!zecR || !zecR.owner.equals(PK.klend)) throw new Error("the ZEC reserve could not be read for its farm");
  if (!usdcR || !usdcR.owner.equals(PK.klend)) throw new Error("the USDC reserve could not be read for its farm");
  const zecFarm = reserveFarmAt(zecR.data, RESERVE_FARM_COLLATERAL);
  const usdcFarm = reserveFarmAt(usdcR.data, RESERVE_FARM_DEBT);
  const users = [zecFarm, usdcFarm].map((f) => (f ? farmUserStatePda(f, obligation) : null));
  const want = users.filter((u): u is PublicKey => u !== null);
  const infos = want.length > 0 ? await conn.getMultipleAccountsInfo(want, commitment) : [];
  const exists = (u: PublicKey) => {
    const a = infos[want.findIndex((x) => x.equals(u))];
    return !!a && a.owner.equals(PK.farms) && a.data.length > 0;
  };
  const slot = (farm: PublicKey | null, user: PublicKey | null): FarmSlot => (farm && user ? { farm, userState: user, userExists: exists(user) } : { farm: null });
  return { zec: slot(zecFarm, users[0] ?? null), usdc: slot(usdcFarm, users[1] ?? null) };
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

/** klend's `init_obligation_farms_for_reserve` for a slot whose user state is missing; [] otherwise. */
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
        { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ],
      data: Buffer.concat([DISC_INIT_OBLIGATION_FARMS, Buffer.from([o.mode])]),
    }),
  ];
}

/** True when either reserve has a farm (the monitor alerts once per change; the record asks for that). */
export function anyFarm(f: ObligationFarms): boolean {
  return f.zec.farm !== null || f.usdc.farm !== null;
}
