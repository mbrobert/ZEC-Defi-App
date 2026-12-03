#!/usr/bin/env node
// Read-only: ties the bytes of a program upgrade to the reviewed build before any Squads member approves it, and the
// deployed program to the same build after it executes (RT-20261126-18). Never signs, never sends.
//
//   node solana/scripts/upgrade-check.mjs --so <path/to/oilskin.so>
//       → the build's hash (sha256 of the file with trailing zero bytes removed — what `solana-verify
//         get-executable-hash` prints). Record it beside the reviewed commit in docs/DEPLOYMENTS.md.
//   node solana/scripts/upgrade-check.mjs --proposal <squads multisig> <transaction index> --program <id>
//                                         (--hash <hex> | --so <path>) --expect <squads vault> --spill <agreed address>
//                                         [--vault-index <n>] [--buffer <announced buffer>] [--rpc <url>]
//       → BEFORE approving, and again before executing: reads the Squads v4 VaultTransaction the proposal will run
//         (PDA [b"multisig", multisig, b"transaction", index as u64 LE]) and exits 0 only when its message holds
//         exactly one instruction, a BPF Upgradeable Loader Upgrade (tag 3) of THAT program, signed by the vault,
//         with no address lookup table; when the buffer it names is a loader Buffer whose authority is already the
//         vault (so its writer can no longer change it) and whose bytes hash to the reviewed build's hash; and when
//         the vault is proven by derivation from a Squads v4 multisig that is autonomous, at least 2-of-n and HAS A
//         TIME LOCK (`authority.mjs` `checkSquadsVault`). `--buffer`, if given, must be the buffer the proposal
//         names. The Upgrade's spill account (paid the buffer's whole balance on execution) must be exactly
//         `--spill`, the address the members agreed (docs/SOLANA-DEPLOY.md §5): a member who proposes could
//         otherwise name their own. Exit 1 on any refusal, by name. (A check of an announced buffer alone proves nothing about what the
//         proposal upgrades from: a second, poisoned, vault-owned buffer is an equally valid source — triage bypass
//         of RT-20261126-18.)
//   node solana/scripts/upgrade-check.mjs --program <id> (--hash <hex> | --so <path>) [--rpc <url>]
//       → AFTER executing (and after the first deploy): exit 0 only when the deployed ProgramData holds that build.
//
// Layouts (solana-sdk `loader-v3-interface` `state.rs`, read 2026-12-03): a Buffer account is u32 tag 1 +
// Option<Pubkey> authority (1 + 32) = 37 bytes of metadata (`size_of_buffer_metadata`), then the program, padded with
// zeros to the buffer's size; ProgramData is 45 bytes of metadata, then the program. The hash trims trailing zeros
// exactly as solana-verify's `get_binary_hash` does (Ellipsis-Labs/solana-verifiable-build `src/main.rs`, read
// 2026-12-03), so this script and `solana-verify get-buffer-hash` / `get-program-hash` print the same value.
// The Squads v4 VaultTransaction layout and seeds, and the loader's Upgrade instruction, are in
// docs/VERIFIED-SOLANA-FACTS.md Addendum 17.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PublicKey } from "@solana/web3.js";
import { BPF_UPGRADEABLE_LOADER, DEFAULT_RPC, SQUADS_SEED_PREFIX, SQUADS_V4_PROGRAM, base58, checkSquadsVault, isBase58Key, readUpgradeAuthority, rpc } from "./authority.mjs";

export const BUFFER_METADATA_SIZE = 37;
export const PROGRAMDATA_METADATA_SIZE = 45;

/** sha256 of the bytes with trailing zero bytes removed (solana-verify `get_binary_hash`), lowercase hex. */
export function binaryHash(bytes) {
  const b = Buffer.from(bytes);
  let end = b.length;
  while (end > 0 && b[end - 1] === 0) end--;
  return createHash("sha256").update(b.subarray(0, end)).digest("hex");
}

const isHash = (h) => typeof h === "string" && /^[0-9a-f]{64}$/.test(h);

async function accountData(url, address, fetchImpl) {
  const r = await rpc(url, "getAccountInfo", [address, { encoding: "base64", commitment: "confirmed" }], fetchImpl);
  if (!r || !r.value) return null;
  return { owner: r.value.owner, data: Buffer.from(r.value.data[0], "base64"), slot: r.context?.slot ?? null };
}

/** A loader-v3 Buffer: its authority (null = none) and the hash of the program it holds. */
export async function readBuffer(url, buffer, fetchImpl = fetch) {
  if (!isBase58Key(buffer)) throw new Error(`buffer ${buffer} is not a base58 key`);
  const a = await accountData(url, buffer, fetchImpl);
  if (!a) throw new Error(`buffer ${buffer}: account absent`);
  if (a.owner !== BPF_UPGRADEABLE_LOADER) throw new Error(`buffer ${buffer}: owned by ${a.owner}, not the BPF upgradeable loader`);
  if (a.data.length < BUFFER_METADATA_SIZE || a.data.readUInt32LE(0) !== 1) throw new Error(`buffer ${buffer}: not a loader Buffer account (tag ${a.data.length >= 4 ? a.data.readUInt32LE(0) : "?"})`);
  const authority = a.data[4] === 1 ? base58(a.data.subarray(5, 37)) : null;
  return { buffer, authority, hash: binaryHash(a.data.subarray(BUFFER_METADATA_SIZE)), readSlot: a.slot };
}

/** Squads v4 `state/seeds.rs`: SEED_TRANSACTION = b"transaction". */
export const SQUADS_SEED_TRANSACTION = "transaction";
/** Anchor's account discriminator for Squads v4 `VaultTransaction`: sha256("account:VaultTransaction")[0..8]. */
export const VAULT_TRANSACTION_DISCRIMINATOR = createHash("sha256").update("account:VaultTransaction").digest().subarray(0, 8);
/** The loader's `UpgradeableLoaderInstruction::Upgrade`, as the u32 LE enum tag 3 it is serialized to. */
export const LOADER_UPGRADE_DATA = Buffer.from([3, 0, 0, 0]);
export const SYSVAR_RENT = "SysvarRent111111111111111111111111111111111";
export const SYSVAR_CLOCK = "SysvarC1ock11111111111111111111111111111111";
const U64_MAX = (1n << 64n) - 1n;

/** The VaultTransaction of proposal `index`: PDA [b"multisig", multisig, b"transaction", index as u64 LE] under Squads v4. */
export function squadsTransactionPda(multisig, index) {
  const i = Buffer.alloc(8);
  i.writeBigUInt64LE(BigInt(index));
  return PublicKey.findProgramAddressSync([Buffer.from(SQUADS_SEED_PREFIX), new PublicKey(multisig).toBuffer(), Buffer.from(SQUADS_SEED_TRANSACTION), i], new PublicKey(SQUADS_V4_PROGRAM))[0].toBase58();
}

/** A program's ProgramData address: PDA [program id] under the BPF upgradeable loader. */
export function programDataAddress(programId) {
  return PublicKey.findProgramAddressSync([new PublicKey(programId).toBuffer()], new PublicKey(BPF_UPGRADEABLE_LOADER))[0].toBase58();
}

/**
 * Squads v4 `VaultTransaction` (Anchor/Borsh, `state/vault_transaction.rs`): discriminator 8 · multisig 32 · creator 32 ·
 * index u64 · bump u8 · vault_index u8 · vault_bump u8 · ephemeral_signer_bumps Vec<u8> · message { num_signers u8,
 * num_writable_signers u8, num_writable_non_signers u8, account_keys Vec<Pubkey>, instructions Vec<{ program_id_index
 * u8, account_indexes Vec<u8>, data Vec<u8> }>, address_table_lookups Vec<{ account_key 32, writable_indexes Vec<u8>,
 * readonly_indexes Vec<u8> }> }. Every Vec is a u32 LE length, then its items. Bytes past the message are ignored.
 */
export function decodeVaultTransaction(data) {
  const b = Buffer.from(data);
  let o = 0;
  const need = (n, what) => {
    if (o + n > b.length) throw new Error(`VaultTransaction truncated at ${what} (offset ${o}, ${b.length} bytes)`);
  };
  const u8 = (what) => (need(1, what), b[o++]);
  const u32 = (what) => {
    need(4, what);
    const v = b.readUInt32LE(o);
    o += 4;
    return v;
  };
  const key = (what) => {
    need(32, what);
    const k = base58(b.subarray(o, o + 32));
    o += 32;
    return k;
  };
  const bytes = (what) => {
    const n = u32(`${what} length`);
    need(n, what);
    const v = Buffer.from(b.subarray(o, o + n));
    o += n;
    return v;
  };
  need(8, "discriminator");
  if (!b.subarray(0, 8).equals(VAULT_TRANSACTION_DISCRIMINATOR)) throw new Error("not a Squads v4 VaultTransaction account (discriminator)");
  o = 8;
  const multisig = key("multisig");
  const creator = key("creator");
  need(8, "index");
  const index = b.readBigUInt64LE(o);
  o += 8;
  const bump = u8("bump");
  const vaultIndex = u8("vault_index");
  const vaultBump = u8("vault_bump");
  const ephemeralSignerBumps = [...bytes("ephemeral_signer_bumps")];
  const numSigners = u8("num_signers");
  const numWritableSigners = u8("num_writable_signers");
  const numWritableNonSigners = u8("num_writable_non_signers");
  const nKeys = u32("account_keys length");
  const accountKeys = [];
  for (let i = 0; i < nKeys; i++) accountKeys.push(key(`account_keys[${i}]`));
  const nIx = u32("instructions length");
  const instructions = [];
  for (let i = 0; i < nIx; i++) instructions.push({ programIdIndex: u8(`instructions[${i}].program_id_index`), accountIndexes: [...bytes(`instructions[${i}].account_indexes`)], data: bytes(`instructions[${i}].data`) });
  const nAlt = u32("address_table_lookups length");
  const addressTableLookups = [];
  for (let i = 0; i < nAlt; i++) addressTableLookups.push({ accountKey: key(`address_table_lookups[${i}]`), writableIndexes: [...bytes("writable_indexes")], readonlyIndexes: [...bytes("readonly_indexes")] });
  return { multisig, creator, index, bump, vaultIndex, vaultBump, ephemeralSignerBumps, message: { numSigners, numWritableSigners, numWritableNonSigners, accountKeys, instructions, addressTableLookups } };
}

/**
 * What the proposal will execute must be exactly one loader Upgrade of `programId`, authorised by the vault: refuses
 * anything else by name, else returns the buffer and spill account it names. Order of the Upgrade's accounts
 * (loader-v3-interface `instruction.rs` `upgrade`): ProgramData, Program, Buffer, spill, Rent sysvar, Clock sysvar,
 * authority (signer).
 */
export function checkUpgradeMessage(vt, { multisig, index, vault, vaultIndex, programId }) {
  const fail = (reason) => ({ ok: false, reason });
  if (vt.multisig !== multisig) return fail(`the VaultTransaction belongs to multisig ${vt.multisig}, not ${multisig}`);
  if (vt.index !== BigInt(index)) return fail(`the VaultTransaction is transaction ${vt.index}, not ${index}`);
  if (vt.vaultIndex !== vaultIndex) return fail(`the proposal runs as vault ${vt.vaultIndex}, not vault ${vaultIndex} (${vault})`);
  const m = vt.message;
  if (m.addressTableLookups.length !== 0) return fail(`the proposal loads accounts from ${m.addressTableLookups.length} address lookup table(s); an upgrade needs none, and their keys cannot be checked here`);
  if (m.instructions.length !== 1) return fail(`the proposal holds ${m.instructions.length} instructions; an upgrade proposal must hold exactly one, the loader's Upgrade`);
  const ix = m.instructions[0];
  const keyAt = (i) => (i < m.accountKeys.length ? m.accountKeys[i] : null);
  const program = keyAt(ix.programIdIndex);
  if (program !== BPF_UPGRADEABLE_LOADER) return fail(`the proposal's instruction calls ${program ?? `account index ${ix.programIdIndex} (out of range)`}, not the BPF upgradeable loader`);
  if (!ix.data.equals(LOADER_UPGRADE_DATA)) return fail(`the proposal's loader instruction is not Upgrade (data ${ix.data.toString("hex") || "empty"}, Upgrade is ${LOADER_UPGRADE_DATA.toString("hex")})`);
  if (ix.accountIndexes.length !== 7) return fail(`the proposal's Upgrade names ${ix.accountIndexes.length} accounts, not 7`);
  const keys = ix.accountIndexes.map(keyAt);
  if (keys.some((k) => k === null)) return fail("the proposal's Upgrade names an account index outside its account keys");
  const [programData, prog, buffer, spill, rent, clock, authority] = keys;
  if (prog !== programId) return fail(`the proposal upgrades program ${prog}, not ${programId}`);
  const pd = programDataAddress(programId);
  if (programData !== pd) return fail(`the proposal's ProgramData is ${programData}, not ${pd} (the program's)`);
  if (rent !== SYSVAR_RENT || clock !== SYSVAR_CLOCK) return fail(`the proposal's Upgrade names ${rent} / ${clock} where the Rent and Clock sysvars belong`);
  if (authority !== vault) return fail(`the proposal's Upgrade authority is ${authority}, not the vault ${vault}`);
  if (!(ix.accountIndexes[6] < m.numSigners)) return fail("the proposal's Upgrade authority is not a signer of the message");
  return { ok: true, buffer, spill, creator: vt.creator };
}

/** The proposal's VaultTransaction, read and decoded; null when no such account exists yet. */
export async function readVaultTransaction(url, multisig, index, fetchImpl = fetch) {
  const address = squadsTransactionPda(multisig, index);
  const a = await accountData(url, address, fetchImpl);
  if (!a) return { address, vt: null };
  if (a.owner !== SQUADS_V4_PROGRAM) throw new Error(`transaction ${address}: owned by ${a.owner}, not Squads v4 ${SQUADS_V4_PROGRAM}`);
  return { address, vt: decodeVaultTransaction(a.data) };
}

/** The hash of what a deployed upgradeable program runs now. */
export async function readProgramHash(url, programId, fetchImpl = fetch) {
  const p = await readUpgradeAuthority(url, programId, fetchImpl);
  const a = await accountData(url, p.programData, fetchImpl);
  if (!a || a.data.length < PROGRAMDATA_METADATA_SIZE) throw new Error(`programdata ${p.programData}: unreadable`);
  return { ...p, hash: binaryHash(a.data.subarray(PROGRAMDATA_METADATA_SIZE)) };
}

export async function main(argv, fetchImpl = fetch, out = console.log, readFile = readFileSync) {
  const arg = (k) => {
    const i = argv.indexOf(k);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const url = arg("--rpc") ?? DEFAULT_RPC;
  const proposalAt = argv.indexOf("--proposal");
  const so = arg("--so");
  const buffer = arg("--buffer");
  const programId = arg("--program");
  let want = arg("--hash")?.toLowerCase();
  if (want !== undefined && !isHash(want)) {
    out(`REFUSED: --hash ${want} is not a 64-character hex sha256`);
    return 1;
  }
  if (so) {
    const h = binaryHash(readFile(so));
    out(`build hash         ${h}  (${so})`);
    if (want && want !== h) {
      out(`REFUSED: the build at ${so} is not the reviewed one (--hash ${want})`);
      return 1;
    }
    want = want ?? h;
  }
  if (!buffer && !programId && proposalAt < 0) {
    if (so) return 0;
    out("usage: node solana/scripts/upgrade-check.mjs --so <file> | --proposal <multisig> <transaction index> --program <id> (--hash <hex> | --so <file>) --expect <vault> --spill <address> [--vault-index <n>] [--buffer <buffer>] | --program <id> (--hash <hex> | --so <file>) [--rpc <url>]");
    return 1;
  }
  if (proposalAt < 0 && buffer) {
    out("REFUSED: a buffer alone proves nothing about what the proposal upgrades from. Run this once the Squads proposal exists:");
    out("  --proposal <squads multisig> <transaction index> --program <program id> --hash <recorded hash> --expect <squads vault> --spill <agreed address>");
    return 1;
  }
  if (!want) {
    out("REFUSED: give the reviewed build's hash (--hash) or the build itself (--so) to compare against");
    return 1;
  }

  if (proposalAt >= 0) return checkProposal(argv, arg, url, want, fetchImpl, out);

  if (programId) {
    const p = await readProgramHash(url, programId, fetchImpl);
    out(`program            ${p.programId}`);
    out(`last deploy slot   ${p.lastDeploySlot}`);
    out(`deployed hash      ${p.hash}`);
    if (p.hash !== want) {
      out(`REFUSED: the deployed program is not the reviewed build (${want})`);
      return 1;
    }
    out("MATCH: the deployed program is the reviewed build.");
    return 0;
  }
  return 1; // unreachable: every other shape was refused above
}

async function checkProposal(argv, arg, url, want, fetchImpl, out) {
  const i = argv.indexOf("--proposal");
  const multisig = argv[i + 1];
  const indexArg = argv[i + 2];
  if (!isBase58Key(multisig) || indexArg === undefined || !/^[0-9]+$/.test(indexArg) || BigInt(indexArg) < 1n || BigInt(indexArg) > U64_MAX) {
    out("REFUSED: --proposal needs <squads multisig> <transaction index> (the index the Squads app shows for the proposal, 1 or more)");
    return 1;
  }
  const index = BigInt(indexArg);
  const programId = arg("--program");
  const expect = arg("--expect");
  const buffer = arg("--buffer");
  const spill = arg("--spill");
  const vaultIndex = arg("--vault-index") === undefined ? 0 : Number(arg("--vault-index"));
  if (!programId || !isBase58Key(programId)) {
    out("REFUSED: --proposal needs --program <the program id the upgrade must be for>");
    return 1;
  }
  if (!expect) {
    out("REFUSED: --proposal needs --expect <squads vault>");
    return 1;
  }
  if (!spill || !isBase58Key(spill)) {
    out("REFUSED: --proposal needs --spill <the address the buffer's balance is returned to on execution — the key that wrote the buffer and paid its rent, or the vault, as recorded in DEPLOYMENTS.md>");
    return 1;
  }
  if (arg("--multisig") !== undefined && arg("--multisig") !== multisig) {
    out(`REFUSED: --multisig ${arg("--multisig")} is not the proposal's multisig ${multisig}`);
    return 1;
  }
  const v = await checkSquadsVault(url, expect, multisig, vaultIndex, fetchImpl);
  if (!v.ok) {
    out(`REFUSED: ${v.reason}`);
    return 1;
  }
  const { address, vt } = await readVaultTransaction(url, multisig, index, fetchImpl);
  out(`proposal           transaction ${index} of multisig ${multisig}`);
  out(`vault transaction  ${address}`);
  if (!vt) {
    out(`REFUSED: no VaultTransaction ${index} exists on multisig ${multisig} on this cluster. Run this after the proposal is created.`);
    return 1;
  }
  const u = checkUpgradeMessage(vt, { multisig, index, vault: expect, vaultIndex, programId });
  if (!u.ok) {
    out(`REFUSED: ${u.reason}. Do not approve.`);
    return 1;
  }
  out(`proposed by        ${u.creator}`);
  out(`upgrades program   ${programId}`);
  out(`from buffer        ${u.buffer}`);
  out(`spill account      ${u.spill}`);
  if (u.spill !== spill) {
    out(`REFUSED: the proposal's spill account is ${u.spill}, not ${spill} — on execution the loader pays it the buffer's whole balance. Do not approve.`);
    return 1;
  }
  if (buffer !== undefined && buffer !== u.buffer) {
    out(`REFUSED: the proposal upgrades from ${u.buffer}, not the announced buffer ${buffer}. Do not approve.`);
    return 1;
  }
  const b = await readBuffer(url, u.buffer, fetchImpl);
  out(`buffer authority   ${b.authority ?? "NONE"}`);
  out(`buffer hash        ${b.hash}`);
  out(`reviewed hash      ${want}`);
  out(`multisig           threshold ${v.multisig.threshold} of ${v.voters} voting members, time lock ${v.multisig.timeLock} s`);
  if (b.authority !== expect) {
    out(`REFUSED: the buffer's authority is ${b.authority ?? "none"}, not the vault — its writer could still change the bytes after this check. Run \`solana program set-buffer-authority ${u.buffer} --new-buffer-authority ${expect}\` first.`);
    return 1;
  }
  if (b.hash !== want) {
    out("REFUSED: the buffer the proposal upgrades from does not hold the reviewed build. Do not approve.");
    return 1;
  }
  out("MATCH: the proposal is one loader Upgrade of this program, by the vault, from a buffer that holds the reviewed");
  out("build and that only the vault can change, returning the buffer's balance to the agreed spill account. Run this again just before executing.");
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(`upgrade-check: ${e.message}`);
      process.exit(1);
    }
  );
}
