// The keeper's hand-written Solana encoders pinned to the program's committed IDL — the twin of verify-abi.mjs.
// Runs inside `npm test -w @zyo/agent` (after tsc, so it reads dist/). Exit 1 on any drift.
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";

const here = dirname(fileURLToPath(import.meta.url));
const idlPath = join(here, "..", "..", "solana", "idl", "oilskin.json");
if (!existsSync(idlPath)) {
  console.error(`verify-solana-idl: ${idlPath} missing (run: node solana/scripts/sync-idl.mjs)`);
  process.exit(1);
}
const idl = JSON.parse(readFileSync(idlPath, "utf8"));
const L = await import(join(here, "..", "dist", "src", "solana", "layouts.js"));

let checks = 0;
let failures = 0;
const check = (label, ok, detail = "") => {
  checks++;
  if (!ok) {
    failures++;
    console.error(`  FAIL ${label}${detail ? ` — ${detail}` : ""}`);
  }
};
const eq = (a, b) => JSON.stringify([...a]) === JSON.stringify([...b]);

// instruction discriminators
const ix = (n) => idl.instructions.find((i) => i.name === n);
check("keeper_protect discriminator", eq(L.OILSKIN_IX.keeperProtect, ix("keeper_protect").discriminator));
check("keeper_protect args", JSON.stringify(ix("keeper_protect").args.map((a) => [a.name, a.type])) === JSON.stringify([["rung_id", "u8"], ["repay_usdc", "u64"], ["sell_zec", "u64"], ["keeper_usdc_in", "u64"]]));
// account discriminators
const acc = (n) => idl.accounts.find((a) => a.name === n);
check("UserAccount discriminator", eq(L.OILSKIN_ACCOUNT.userAccount, acc("UserAccount").discriminator));
check("Grant discriminator", eq(L.OILSKIN_ACCOUNT.grant, acc("Grant").discriminator));
// account order of keeper_protect
const flat = (accs, p = "") => accs.flatMap((a) => (a.accounts ? flat(a.accounts, p + a.name + ".") : [p + a.name]));
const order = flat(ix("keeper_protect").accounts);
check("keeper_protect account order", JSON.stringify(order) === JSON.stringify([...L.KEEPER_PROTECT_ACCOUNT_ORDER]), `idl=${order.join(",")}`);
// writable/signer flags as encoded
const { PublicKey } = await import("@solana/web3.js");
const k = new PublicKey("11111111111111111111111111111112");
// RT-20261124-27: no farm on either reserve — Anchor's None (the program's id, read-only) in each FarmPair slot
// RT-20261127-2: today's oracle shape (Pyth and Switchboard unset, one Scope feed both reserves name)
const todayOracles = [L.NULL_ORACLE, L.NULL_ORACLE, L.NULL_ORACLE, k];
const built = L.ixKeeperProtect({ program: k, keeper: k, account: k, grant: k, obligation: k, accountZec: k, accountUsdc: k, keeperUsdc: k, keeperZec: k, farms: { zec: { farm: null }, usdc: { farm: null } }, oracles: { zec: todayOracles, usdc: todayOracles } }, 1, 1n, 0n, 0n);
const idlAccs = flat(ix("keeper_protect").accounts.map((a) => a)).map((n) => n);
const flagsOf = (accs, p = "") => accs.flatMap((a) => (a.accounts ? flagsOf(a.accounts, p + a.name + ".") : [{ name: p + a.name, writable: !!a.writable, signer: !!a.signer, optional: !!a.optional }]));
const idlFlags = flagsOf(ix("keeper_protect").accounts);
check("keeper_protect key count", built.keys.length === idlFlags.length, `${built.keys.length} vs ${idlFlags.length}`);
idlFlags.forEach((f, i) => {
  const key = built.keys[i];
  if (!key) return;
  // Anchor's optional-account None (RT-20261124-27's farm slots) is the program's own id, read-only
  const none = f.optional && key.pubkey.equals(k);
  check(`keeper_protect[${i}] ${f.name} writable`, none ? key.isWritable === false : key.isWritable === f.writable, `encoded ${key.isWritable}, idl ${f.writable}${none ? " (None)" : ""}`);
  check(`keeper_protect[${i}] ${f.name} signer`, key.isSigner === f.signer, `encoded ${key.isSigner}, idl ${f.signer}`);
});
// RT-20261124-27, farms on: distinct keys, so a swapped slot shows. Each named account sits at the IDL's own position,
// and the farm slots carry the farm and THIS obligation's user state, writable.
{
  const F = await import(join(here, "..", "dist", "src", "solana", "farms.js"));
  const distinct = Object.fromEntries(["program", "keeper", "account", "grant", "obligation", "accountZec", "accountUsdc", "keeperUsdc", "keeperZec", "cf", "df"].map((n) => [n, PublicKey.unique()]));
  const zec = { farm: distinct.cf, userState: F.farmUserStatePda(distinct.cf, distinct.obligation), userExists: true };
  const usdc = { farm: distinct.df, userState: F.farmUserStatePda(distinct.df, distinct.obligation), userExists: true };
  const b = L.ixKeeperProtect({ ...distinct, farms: { zec, usdc }, oracles: { zec: [L.NULL_ORACLE, L.NULL_ORACLE, L.NULL_ORACLE, k], usdc: [L.NULL_ORACLE, L.NULL_ORACLE, L.NULL_ORACLE, k] } }, 1, 1n, 0n, 0n);
  const want = { keeper: distinct.keeper, account: distinct.account, grant: distinct.grant, obligation: distinct.obligation, account_zec: distinct.accountZec, account_usdc: distinct.accountUsdc, keeper_usdc: distinct.keeperUsdc, keeper_zec: distinct.keeperZec, "zec_farm.farm_state": zec.farm, "zec_farm.user_state": zec.userState, "usdc_farm.farm_state": usdc.farm, "usdc_farm.user_state": usdc.userState };
  check("keeper_protect (farms on) key count", b.keys.length === idlFlags.length, `${b.keys.length} vs ${idlFlags.length}`);
  for (const [name, key] of Object.entries(want)) {
    const i = idlFlags.findIndex((f) => f.name === name);
    check(`keeper_protect (farms on) ${name} at the IDL's position`, i >= 0 && !!b.keys[i] && b.keys[i].pubkey.equals(key), `idx ${i}`);
    if (name.includes("_farm.")) check(`keeper_protect (farms on) ${name} writable`, i >= 0 && b.keys[i]?.isWritable === true);
  }
}
// RT-20261127-2, oracles moved: the ZEC reserve's Scope feed in kamino.scope_prices; the USDC reserve's own feed and
// a Pyth account it names follow the named accounts as remaining accounts, read-only, once each.
{
  const [zf, uf, py] = [PublicKey.unique(), PublicKey.unique(), PublicKey.unique()];
  const oracles = { zec: [L.NULL_ORACLE, L.NULL_ORACLE, L.NULL_ORACLE, zf], usdc: [py, L.NULL_ORACLE, PublicKey.default, uf] };
  const b = L.ixKeeperProtect({ program: k, keeper: k, account: k, grant: k, obligation: k, accountZec: k, accountUsdc: k, keeperUsdc: k, keeperZec: k, farms: { zec: { farm: null }, usdc: { farm: null } }, oracles }, 1, 1n, 0n, 0n);
  const si = idlFlags.findIndex((f) => f.name === "kamino.scope_prices");
  check("keeper_protect (oracles moved) scope_prices is the ZEC reserve's feed", si >= 0 && b.keys[si].pubkey.equals(zf) && !b.keys[si].isWritable);
  const rest = b.keys.slice(idlFlags.length);
  check("keeper_protect (oracles moved) remaining accounts are the other configured oracles", rest.length === 2 && rest[0].pubkey.equals(py) && rest[1].pubkey.equals(uf) && rest.every((r) => !r.isWritable && !r.isSigner), rest.map((r) => r.pubkey.toBase58()).join(","));
}
// data layout: 8 + 1 + 8 + 8 + 8
check("keeper_protect data length", built.data.length === 33, `${built.data.length}`);
// layout sizes vs IDL types
const sizeOf = (t) => (typeof t === "string" ? { u8: 1, u16: 2, u64: 8, i64: 8, pubkey: 32 }[t] : t.array ? sizeOf(t.array[0]) * t.array[1] : NaN);
const typeSize = (name) => 8 + idl.types.find((t) => t.name === name).type.fields.reduce((s, f) => s + sizeOf(f.type), 0);
check("UserAccount length", L.USER_ACCOUNT_LEN === typeSize("UserAccount"), `${L.USER_ACCOUNT_LEN} vs ${typeSize("UserAccount")}`);
check("Grant length", L.GRANT_LEN === typeSize("Grant"), `${L.GRANT_LEN} vs ${typeSize("Grant")}`);
// klend discriminators are sha256("global:<name>")[..8] — recompute
const disc = (n) => createHash("sha256").update(`global:${n}`).digest().subarray(0, 8);
check("klend refresh_reserve discriminator", eq(L.KLEND_IX.refreshReserve, disc("refresh_reserve")));
check("klend refresh_obligation discriminator", eq(L.KLEND_IX.refreshObligation, disc("refresh_obligation")));
const adisc = (n) => createHash("sha256").update(`account:${n}`).digest().subarray(0, 8);
check("klend Obligation account discriminator", eq(L.KLEND_ACCOUNT.obligation, adisc("Obligation")));
check("klend Reserve account discriminator", eq(L.KLEND_ACCOUNT.reserve, adisc("Reserve")));
check("program errors table present", Array.isArray(idl.errors) && idl.errors.some((e) => e.name === "ProtectionIneffective"));
for (const e of L.OILSKIN_ERRORS) {
  const idlErr = idl.errors.find((x) => x.name === e.name);
  check(`error ${e.name} code`, !!idlErr && idlErr.code === e.code, `encoded ${e.code}, idl ${idlErr?.code}`);
}

console.log(`verify-solana-idl: ${checks - failures}/${checks} checks passed against ${idl.address}`);
process.exit(failures ? 1 : 0);
