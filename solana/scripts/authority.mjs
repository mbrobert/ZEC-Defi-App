#!/usr/bin/env node
// Read-only: who holds a Solana program's upgrade authority, and the exact hand-over command for the founder.
// Never signs, never sends. Reads with fetch; derives the Squads vault with @solana/web3.js.
//
//   node solana/scripts/authority.mjs --program <id> [--rpc <url>]                 → the current authority
//   node solana/scripts/authority.mjs --program <id> --expect <squads vault> --multisig <squads multisig>
//                                     [--vault-index <n>] [--expect-members <key[:mask]>,…] [--rpc <url>]
//       → proves the vault IS vault <n> (default 0) of that Squads v4 multisig, by deriving it from the multisig's
//         address with the program's own seeds, and that the multisig is a real, autonomous, at-least-2-of-n
//         Squads v4 multisig with a time lock (RT-20261126-18); then prints every member's key and permissions, and,
//         given `--expect-members`, refuses unless the members are exactly that list (a `:mask` — Squads' permission
//         bits, 1 initiate + 2 vote + 4 execute — pins that member's permissions too); only then reports. Exit 0
//         when the hand-over is DONE (authority already the vault), exit 2 when it is PENDING (command printed),
//         exit 1 on any refusal. DONE is never reported before the vault and member checks have passed
//         (RT-20261126-16).
//
// The BPF upgradeable loader's account layouts (solana-sdk `bpf_loader_upgradeable::UpgradeableLoaderState`):
//   Program     = u32 enum tag 2 + programdata_address (32)                          → 36 bytes
//   ProgramData = u32 enum tag 3 + slot u64 + Option<Pubkey> (1 + 32) + the ELF     → authority at 13..45
// Squads Protocol v4 program `SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf` — executable and IMMUTABLE (no upgrade
// authority), read live 2026-12-03 (VERIFIED-SOLANA-FACTS.md Addendum 13, which also records its seeds and the
// Multisig account layout from Squads' source). `SMPLecH534NA9acpos4G6x7uf3LWbCAwZQE9e8ZekMu`, which this file
// named as v4 until 2026-12-03, is Squads v3 (squads-mpl): an account it owns is refused by name.
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { PublicKey } from "@solana/web3.js";

export const BPF_UPGRADEABLE_LOADER = "BPFLoaderUpgradeab1e11111111111111111111111";
export const SQUADS_V4_PROGRAM = "SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf";
export const SQUADS_V3_PROGRAM = "SMPLecH534NA9acpos4G6x7uf3LWbCAwZQE9e8ZekMu";
export const SYSTEM_PROGRAM = "11111111111111111111111111111111";
export const DEFAULT_RPC = "https://api.mainnet-beta.solana.com";
/** Squads v4 `state/seeds.rs`: SEED_PREFIX = SEED_MULTISIG = b"multisig", SEED_VAULT = b"vault". */
export const SQUADS_SEED_PREFIX = "multisig";
export const SQUADS_SEED_VAULT = "vault";
/** Anchor's account discriminator for Squads v4 `Multisig`: sha256("account:Multisig")[0..8]. */
export const MULTISIG_DISCRIMINATOR = createHash("sha256").update("account:Multisig").digest().subarray(0, 8);
/** Squads v4 `Permission` bits (`state/multisig.rs`): Initiate 1 << 0, Vote 1 << 1, Execute 1 << 2. */
export const PERMISSION_INITIATE = 1;
export const PERMISSION_VOTE = 2;
export const PERMISSION_EXECUTE = 4;

/** A member's permission mask in words, e.g. "initiate, vote, execute (7)". */
export function permissionNames(mask) {
  const names = [[PERMISSION_INITIATE, "initiate"], [PERMISSION_VOTE, "vote"], [PERMISSION_EXECUTE, "execute"]].filter(([b]) => (mask & b) !== 0).map(([, n]) => n);
  const unknown = mask & ~(PERMISSION_INITIATE | PERMISSION_VOTE | PERMISSION_EXECUTE);
  if (unknown) names.push(`unknown bits 0x${unknown.toString(16)}`);
  return `${names.length ? names.join(", ") : "none"} (${mask})`;
}

/** `--expect-members`: comma-separated `key` or `key:mask` (mask 0..7). Throws on a malformed or repeated entry. */
export function parseExpectedMembers(list) {
  const out = [];
  for (const raw of String(list).split(",").map((x) => x.trim()).filter(Boolean)) {
    const [key, mask, ...rest] = raw.split(":");
    if (rest.length || !isBase58Key(key)) throw new Error(`--expect-members entry ${raw} is not <key> or <key>:<mask>`);
    if (mask !== undefined && !/^[0-7]$/.test(mask)) throw new Error(`--expect-members entry ${raw}: the mask must be 0..7 (1 initiate + 2 vote + 4 execute)`);
    if (out.some((m) => m.key === key)) throw new Error(`--expect-members names ${key} twice`);
    out.push({ key, permissions: mask === undefined ? null : Number(mask) });
  }
  if (!out.length) throw new Error("--expect-members is empty");
  return out;
}

/** Every difference between the multisig's members and the expected list, in words (empty = the same). */
export function memberDifferences(members, expected) {
  const diffs = [];
  for (const e of expected) {
    const m = members.find((x) => x.key === e.key);
    if (!m) diffs.push(`expected member ${e.key} is not a member`);
    else if (e.permissions !== null && m.permissions !== e.permissions) diffs.push(`member ${e.key} has ${permissionNames(m.permissions)}, expected ${permissionNames(e.permissions)}`);
  }
  for (const m of members) if (!expected.some((e) => e.key === m.key)) diffs.push(`member ${m.key} (${permissionNames(m.permissions)}) is not in the expected list`);
  if (new Set(members.map((m) => m.key)).size !== members.length) diffs.push("the multisig lists a member twice");
  return diffs;
}

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function base58(bytes) {
  let n = 0n;
  for (const x of bytes) n = (n << 8n) | BigInt(x);
  let s = "";
  while (n > 0n) {
    s = B58[Number(n % 58n)] + s;
    n /= 58n;
  }
  for (const x of bytes) {
    if (x !== 0) break;
    s = "1" + s;
  }
  return s;
}
export const isBase58Key = (s) => typeof s === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);

export async function rpc(url, method, params, fetchImpl = fetch) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    if (res.status === 429 || res.status >= 500) {
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
      continue;
    }
    const j = await res.json();
    if (j.error) throw new Error(`${method}: ${j.error.message}`);
    return j.result;
  }
  throw new Error(`${method}: rate limited four times`);
}

const account = async (url, address, fetchImpl, dataSlice) => {
  const r = await rpc(url, "getAccountInfo", [address, { encoding: "base64", commitment: "confirmed", ...(dataSlice ? { dataSlice } : {}) }], fetchImpl);
  if (!r || !r.value) return null;
  return { owner: r.value.owner, executable: r.value.executable, lamports: r.value.lamports, data: Buffer.from(r.value.data[0], "base64"), slot: r.context?.slot ?? null };
};

/** The program's ProgramData and current upgrade authority (null = immutable). */
export async function readUpgradeAuthority(url, programId, fetchImpl = fetch) {
  if (!isBase58Key(programId)) throw new Error(`program id ${programId} is not a base58 key`);
  const prog = await account(url, programId, fetchImpl);
  if (!prog) throw new Error(`program ${programId}: account absent`);
  if (!prog.executable) throw new Error(`program ${programId}: not executable`);
  if (prog.owner !== BPF_UPGRADEABLE_LOADER) throw new Error(`program ${programId}: owned by ${prog.owner}, not the BPF upgradeable loader (non-upgradeable loaders have no authority to hand over)`);
  if (prog.data.length !== 36 || prog.data.readUInt32LE(0) !== 2) throw new Error(`program ${programId}: unexpected Program account layout (${prog.data.length} bytes, tag ${prog.data.length >= 4 ? prog.data.readUInt32LE(0) : "?"})`);
  const programData = base58(prog.data.subarray(4, 36));
  const pd = await account(url, programData, fetchImpl, { offset: 0, length: 45 });
  if (!pd) throw new Error(`programdata ${programData}: account absent`);
  if (pd.owner !== BPF_UPGRADEABLE_LOADER || pd.data.length < 45 || pd.data.readUInt32LE(0) !== 3) throw new Error(`programdata ${programData}: unexpected layout`);
  const hasAuthority = pd.data[12] === 1;
  return { programId, programData, lastDeploySlot: Number(pd.data.readBigUInt64LE(4)), upgradeAuthority: hasAuthority ? base58(pd.data.subarray(13, 45)) : null, readSlot: pd.slot };
}

/** Vault `index` of a Squads v4 multisig: PDA [b"multisig", multisig, b"vault", index as u8] under Squads v4. */
export function squadsVaultPda(multisig, index = 0) {
  return PublicKey.findProgramAddressSync(
    [Buffer.from(SQUADS_SEED_PREFIX), new PublicKey(multisig).toBuffer(), Buffer.from(SQUADS_SEED_VAULT), Buffer.from([index])],
    new PublicKey(SQUADS_V4_PROGRAM)
  )[0].toBase58();
}

/**
 * Squads v4 `Multisig` (Anchor/Borsh): discriminator 8 · create_key 32 · config_authority 32 · threshold u16 ·
 * time_lock u32 · transaction_index u64 · stale_transaction_index u64 · rent_collector Option<Pubkey> (1, or
 * 1 + 32) · bump u8 · members Vec<{ key 32, permissions u8 }> (u32 length, then 33 bytes each).
 */
export function decodeMultisig(data) {
  const b = Buffer.from(data);
  if (b.length < 8 || !b.subarray(0, 8).equals(MULTISIG_DISCRIMINATOR)) throw new Error("not a Squads v4 Multisig account (discriminator)");
  if (b.length < 99) throw new Error(`Multisig account is ${b.length} bytes, too short`);
  const createKey = base58(b.subarray(8, 40));
  const configAuthority = base58(b.subarray(40, 72));
  const threshold = b.readUInt16LE(72);
  const timeLock = b.readUInt32LE(74);
  let o = 94;
  const hasRentCollector = b[o] === 1;
  o += 1;
  const rentCollector = hasRentCollector ? base58(b.subarray(o, o + 32)) : null;
  if (hasRentCollector) o += 32;
  o += 1; // bump
  if (b.length < o + 4) throw new Error("Multisig account truncated before its members");
  const n = b.readUInt32LE(o);
  o += 4;
  if (b.length < o + 33 * n) throw new Error(`Multisig account truncated: ${n} members do not fit`);
  const members = [];
  for (let i = 0; i < n; i++, o += 33) members.push({ key: base58(b.subarray(o, o + 32)), permissions: b[o + 32] });
  return { createKey, configAuthority, threshold, timeLock, rentCollector, members };
}

/**
 * The hand-over target must be PROVEN to be a Squads v4 vault (RT-20261126-16): the vault is derived from the
 * multisig's address with Squads' own seeds, and the multisig is read on chain — owned by Squads v4, decoded,
 * autonomous (no config authority that alone could change members or threshold), threshold at least 2, at
 * least that many members able to vote, and a time lock above zero, so an approved upgrade waits before it can
 * execute and a bad one can be seen and the users warned (RT-20261126-18; its length is the founder's choice). A funded system account, a typo, the multisig's own address, or a v3
 * account all fail here.
 */
export async function checkSquadsVault(url, vault, multisig, vaultIndex = 0, fetchImpl = fetch) {
  if (!isBase58Key(vault)) return { ok: false, reason: `${vault} is not a base58 key` };
  if (!isBase58Key(multisig)) return { ok: false, reason: `--multisig ${multisig} is not a base58 key (the vault is proven by deriving it from the multisig)` };
  if (!Number.isInteger(vaultIndex) || vaultIndex < 0 || vaultIndex > 255) return { ok: false, reason: `--vault-index ${vaultIndex} is not 0..255` };
  const derived = squadsVaultPda(multisig, vaultIndex);
  if (derived !== vault) return { ok: false, reason: `${vault} is not vault ${vaultIndex} of multisig ${multisig} (that vault is ${derived})` };
  const m = await account(url, multisig, fetchImpl);
  if (!m) return { ok: false, reason: `multisig ${multisig}: account absent on this cluster` };
  if (m.owner === SQUADS_V3_PROGRAM) return { ok: false, reason: `multisig ${multisig}: owned by Squads v3 (${SQUADS_V3_PROGRAM}), not Squads v4 ${SQUADS_V4_PROGRAM}` };
  if (m.owner !== SQUADS_V4_PROGRAM) return { ok: false, reason: `multisig ${multisig}: owned by ${m.owner}, not Squads v4 ${SQUADS_V4_PROGRAM}` };
  let ms;
  try {
    ms = decodeMultisig(m.data);
  } catch (e) {
    return { ok: false, reason: `multisig ${multisig}: ${e.message}` };
  }
  if (ms.configAuthority !== SYSTEM_PROGRAM) return { ok: false, reason: `multisig ${multisig} is a controlled multisig: ${ms.configAuthority} alone can change its members and threshold` };
  if (ms.threshold < 2) return { ok: false, reason: `multisig ${multisig}: threshold ${ms.threshold} — one key would hold the upgrade authority` };
  const voters = ms.members.filter((x) => (x.permissions & PERMISSION_VOTE) !== 0).length;
  if (voters < ms.threshold) return { ok: false, reason: `multisig ${multisig}: ${voters} voting members cannot reach threshold ${ms.threshold}` };
  if (ms.timeLock === 0) return { ok: false, reason: `multisig ${multisig}: time lock 0 — an approved upgrade would execute at once; set a time lock in Squads first` };
  const v = await account(url, vault, fetchImpl);
  if (v && v.owner !== SYSTEM_PROGRAM) return { ok: false, reason: `${vault}: owned by ${v.owner}; a Squads vault is a system-owned PDA` };
  return { ok: true, kind: `vault ${vaultIndex} of Squads v4 multisig ${multisig}`, multisig: ms, voters };
}

export function handoverCommand(programId, vault, url) {
  return `solana program set-upgrade-authority ${programId} --new-upgrade-authority ${vault} --skip-new-upgrade-authority-signer-check --url ${url}`;
}

export async function main(argv, fetchImpl = fetch, out = console.log) {
  const arg = (k) => {
    const i = argv.indexOf(k);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const programId = arg("--program");
  const url = arg("--rpc") ?? DEFAULT_RPC;
  const expect = arg("--expect");
  const multisig = arg("--multisig");
  const vaultIndex = arg("--vault-index") === undefined ? 0 : Number(arg("--vault-index"));
  if (!programId) {
    out("usage: node solana/scripts/authority.mjs --program <id> [--expect <squads vault> --multisig <squads multisig> [--vault-index <n>] [--expect-members <key[:mask]>,…]] [--rpc <url>]");
    return 1;
  }
  let expectedMembers = null;
  if (argv.includes("--expect-members")) {
    try {
      expectedMembers = parseExpectedMembers(arg("--expect-members") ?? "");
    } catch (e) {
      out(`REFUSED: ${e.message}`);
      return 1;
    }
    if (!expect) {
      out("REFUSED: --expect-members needs --expect <squads vault> and --multisig <squads multisig>");
      return 1;
    }
  }
  const a = await readUpgradeAuthority(url, programId, fetchImpl);
  out(`program            ${a.programId}`);
  out(`programdata        ${a.programData}`);
  out(`last deploy slot   ${a.lastDeploySlot}`);
  out(`upgrade authority  ${a.upgradeAuthority ?? "NONE — the program is immutable"}`);
  out(`read at slot       ${a.readSlot ?? "?"} (${url})`);
  if (!expect) return 0;
  if (!multisig) {
    out("REFUSED: --expect needs --multisig <the Squads multisig account>, so the vault can be proven by derivation");
    return 1;
  }
  // The vault check runs FIRST, whatever the authority is now: DONE is a claim about a Squads vault (RT-20261126-16).
  const v = await checkSquadsVault(url, expect, multisig, vaultIndex, fetchImpl);
  if (!v.ok) {
    out(`REFUSED: ${v.reason}`);
    return 1;
  }
  out(`target             ${expect} — ${v.kind}`);
  out(`multisig           threshold ${v.multisig.threshold} of ${v.voters} voting members (${v.multisig.members.length} members), time lock ${v.multisig.timeLock} s`);
  for (const m of v.multisig.members) out(`member             ${m.key}  ${permissionNames(m.permissions)}`);
  if (expectedMembers) {
    const diffs = memberDifferences(v.multisig.members, expectedMembers);
    if (diffs.length) {
      for (const d of diffs) out(`REFUSED: ${d}`);
      out("REFUSED: the multisig's members are not the expected list — check them with every member before anything is handed over");
      return 1;
    }
    out(`members            exactly the ${expectedMembers.length} expected (--expect-members)`);
  }
  if (a.upgradeAuthority === null) {
    out("REFUSED: an immutable program has no authority to hand over");
    return 1;
  }
  if (a.upgradeAuthority === expect) {
    out(`DONE: the upgrade authority is ${expect}, vault ${vaultIndex} of the Squads v4 multisig ${multisig}`);
    return 0;
  }
  out("");
  out("PENDING. The founder runs this, in his terminal, with the CURRENT authority's key as the default signer;");
  out("nothing in this repository signs it. Then re-run this script with the same --expect and --multisig to confirm DONE:");
  out("");
  out(`  ${handoverCommand(programId, expect, url)}`);
  return 2;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => {
    console.error(`authority: ${e.message}`);
    process.exit(1);
  });
}
