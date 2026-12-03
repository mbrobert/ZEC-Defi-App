#!/usr/bin/env node
// Read-only: ties the bytes of a program upgrade to the reviewed build before any Squads member approves it, and the
// deployed program to the same build after it executes (RT-20261126-18). Never signs, never sends.
//
//   node solana/scripts/upgrade-check.mjs --so <path/to/oilskin.so>
//       → the build's hash (sha256 of the file with trailing zero bytes removed — what `solana-verify
//         get-executable-hash` prints). Record it beside the reviewed commit in docs/DEPLOYMENTS.md.
//   node solana/scripts/upgrade-check.mjs --buffer <buffer> (--hash <hex> | --so <path>) --expect <squads vault>
//                                         --multisig <squads multisig> [--vault-index <n>] [--rpc <url>]
//       → BEFORE approving: exit 0 only when the buffer is a loader Buffer whose authority is already the vault (so
//         its writer can no longer change it), its bytes hash to the reviewed build's hash, and the vault is proven
//         by derivation from a Squads v4 multisig that is autonomous, at least 2-of-n and HAS A TIME LOCK
//         (`authority.mjs` `checkSquadsVault`). Exit 1 on any refusal, by name.
//   node solana/scripts/upgrade-check.mjs --program <id> (--hash <hex> | --so <path>) [--rpc <url>]
//       → AFTER executing (and after the first deploy): exit 0 only when the deployed ProgramData holds that build.
//
// Layouts (solana-sdk `loader-v3-interface` `state.rs`, read 2026-12-03): a Buffer account is u32 tag 1 +
// Option<Pubkey> authority (1 + 32) = 37 bytes of metadata (`size_of_buffer_metadata`), then the program, padded with
// zeros to the buffer's size; ProgramData is 45 bytes of metadata, then the program. The hash trims trailing zeros
// exactly as solana-verify's `get_binary_hash` does (Ellipsis-Labs/solana-verifiable-build `src/main.rs`, read
// 2026-12-03), so this script and `solana-verify get-buffer-hash` / `get-program-hash` print the same value.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { BPF_UPGRADEABLE_LOADER, DEFAULT_RPC, base58, checkSquadsVault, isBase58Key, readUpgradeAuthority, rpc } from "./authority.mjs";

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
  if (!buffer && !programId) {
    if (so) return 0;
    out("usage: node solana/scripts/upgrade-check.mjs --so <file> | --buffer <buffer> (--hash <hex> | --so <file>) --expect <vault> --multisig <multisig> [--vault-index <n>] | --program <id> (--hash <hex> | --so <file>) [--rpc <url>]");
    return 1;
  }
  if (!want) {
    out("REFUSED: give the reviewed build's hash (--hash) or the build itself (--so) to compare against");
    return 1;
  }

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

  const expect = arg("--expect");
  const multisig = arg("--multisig");
  const vaultIndex = arg("--vault-index") === undefined ? 0 : Number(arg("--vault-index"));
  if (!expect || !multisig) {
    out("REFUSED: --buffer needs --expect <squads vault> and --multisig <squads multisig>");
    return 1;
  }
  const v = await checkSquadsVault(url, expect, multisig, vaultIndex, fetchImpl);
  if (!v.ok) {
    out(`REFUSED: ${v.reason}`);
    return 1;
  }
  const b = await readBuffer(url, buffer, fetchImpl);
  out(`buffer             ${b.buffer}`);
  out(`buffer authority   ${b.authority ?? "NONE"}`);
  out(`buffer hash        ${b.hash}`);
  out(`reviewed hash      ${want}`);
  out(`multisig           threshold ${v.multisig.threshold} of ${v.voters} voting members, time lock ${v.multisig.timeLock} s`);
  if (b.authority !== expect) {
    out(`REFUSED: the buffer's authority is ${b.authority ?? "none"}, not the vault — its writer could still change the bytes after this check. Run \`solana program set-buffer-authority ${buffer} --new-buffer-authority ${expect}\` first.`);
    return 1;
  }
  if (b.hash !== want) {
    out("REFUSED: the buffer does not hold the reviewed build. Do not approve.");
    return 1;
  }
  out("MATCH: the buffer holds the reviewed build and only the vault can change it. Approve in Squads only if the");
  out("proposal's Upgrade instruction names this buffer and this program.");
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
