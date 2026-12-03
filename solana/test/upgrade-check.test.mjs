// RT-20261126-18: the upgrade check (solana/scripts/upgrade-check.mjs) against a fake RPC. Before any Squads member
// approves (and again before executing), the Squads proposal must be exactly one loader Upgrade of the program by the
// vault, and the buffer IT names must already belong to the vault and hold exactly the reviewed build; after
// execution, the program must run it. No network, no keys.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { BPF_UPGRADEABLE_LOADER, MULTISIG_DISCRIMINATOR, SQUADS_V4_PROGRAM, squadsVaultPda } from "../scripts/authority.mjs";
import {
  BUFFER_METADATA_SIZE,
  LOADER_UPGRADE_DATA,
  SYSVAR_CLOCK,
  SYSVAR_RENT,
  VAULT_TRANSACTION_DISCRIMINATOR,
  binaryHash,
  decodeVaultTransaction,
  main,
  programDataAddress,
  readBuffer,
  squadsTransactionPda,
} from "../scripts/upgrade-check.mjs";
import { PublicKey } from "@solana/web3.js";

const SYSTEM = "11111111111111111111111111111111";
const MULTISIG = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const VAULT = squadsVaultPda(MULTISIG, 0);
const WRITER = "A11EznxnJM3JrjUvAq16wqoVyPRNz522mdQm6mSmzMeR";
const BUFFER = "7Y5m2Jd3Q3s7VqkY9iZ8Y4cV7c3d9RrXk2wLp1nQ4bBz";
const PROGRAM = "Gw2UE3MixYgA8c7nLZC9UF2z3z5dWfzrFW7ESmi5Scog";
const PROGRAMDATA = "Fy3YMJCvwbAXUgUM5b91ucUVA3jYzwWLHL3MwBqKsh8n";

const REVIEWED = Buffer.concat([Buffer.from("\x7fELF reviewed build"), Buffer.alloc(40, 7)]);
const POISONED = Buffer.concat([Buffer.from("\x7fELF poisoned build"), Buffer.alloc(40, 7)]);
const key = (s) => new PublicKey(s).toBuffer();

function bufferAccount(program, authority, padTo = program.length + 64) {
  const head = Buffer.alloc(BUFFER_METADATA_SIZE);
  head.writeUInt32LE(1, 0);
  if (authority) {
    head[4] = 1;
    key(authority).copy(head, 5);
  }
  return Buffer.concat([head, program, Buffer.alloc(padTo - program.length)]);
}
function programDataAccount(program, authority) {
  const head = Buffer.alloc(45);
  head.writeUInt32LE(3, 0);
  head.writeBigUInt64LE(500n, 4);
  head[12] = 1;
  key(authority).copy(head, 13);
  return Buffer.concat([head, program, Buffer.alloc(100)]);
}
function multisigAccount(timeLock = 3_600) {
  const nums = Buffer.alloc(22);
  nums.writeUInt16LE(2, 0);
  nums.writeUInt32LE(timeLock, 2);
  const len = Buffer.alloc(4);
  len.writeUInt32LE(3, 0);
  return Buffer.concat([MULTISIG_DISCRIMINATOR, key(MULTISIG), Buffer.alloc(32), nums, Buffer.from([0, 255]), len, ...[WRITER, PROGRAM, BUFFER].flatMap((k) => [key(k), Buffer.from([7])])]);
}
function fakeRpc(accounts) {
  return async (_url, init) => {
    const req = JSON.parse(init.body);
    assert.equal(req.method, "getAccountInfo", "read-only");
    const a = accounts[req.params[0]];
    const value = a ? { owner: a.owner, executable: !!a.executable, lamports: 1, data: [a.data.toString("base64"), "base64"] } : null;
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { context: { slot: 1 }, value } }));
  };
}
const chain = (bufferData, timeLock) => ({ [MULTISIG]: { owner: SQUADS_V4_PROGRAM, data: multisigAccount(timeLock) }, [BUFFER]: { owner: BPF_UPGRADEABLE_LOADER, data: bufferData } });
const run = async (argv, accounts) => {
  const lines = [];
  const code = await main(argv, fakeRpc(accounts), (l) => lines.push(l), () => REVIEWED);
  return { code, text: lines.join("\n") };
};
const H = binaryHash(REVIEWED);

// --- the Squads proposal (a v4 VaultTransaction) -------------------------------------------------------------------
const BUFFER_2 = "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T";
const SPILL = WRITER;
const INDEX = 7n;
const VT = squadsTransactionPda(MULTISIG, INDEX);
const u32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
};
const vec = (items) => Buffer.concat([u32(items.length), ...items]);
const bytesVec = (b) => Buffer.concat([u32(b.length), Buffer.from(b)]);
/** The loader's Upgrade as Squads would store it, before any change a test makes. */
function upgradeMessage(o = {}) {
  const keys = o.keys ?? [VAULT, programDataAddress(PROGRAM), PROGRAM, o.buffer ?? BUFFER, SPILL, SYSVAR_RENT, SYSVAR_CLOCK, BPF_UPGRADEABLE_LOADER];
  const upgrade = { program: o.programIndex ?? 7, accounts: o.accounts ?? [1, 2, 3, 4, 5, 6, 0], data: o.data ?? LOADER_UPGRADE_DATA };
  const ixs = [upgrade, ...(o.extra ?? [])];
  return {
    numSigners: o.numSigners ?? 1,
    keys,
    ixs,
    alts: o.alts ?? [],
  };
}
function vaultTransactionAccount(o = {}) {
  const m = o.message ?? upgradeMessage();
  const idx = Buffer.alloc(8);
  idx.writeBigUInt64LE(o.index ?? INDEX);
  return Buffer.concat([
    o.discriminator ?? VAULT_TRANSACTION_DISCRIMINATOR,
    key(o.multisig ?? MULTISIG),
    key(WRITER), // creator: the buffer writer is also the proposer (the bypass's actor)
    idx,
    Buffer.from([254, o.vaultIndex ?? 0, 255]), // bump, vault_index, vault_bump
    bytesVec([]), // ephemeral_signer_bumps
    Buffer.from([m.numSigners, 1, 4]),
    vec(m.keys.map(key)),
    vec(m.ixs.map((ix) => Buffer.concat([Buffer.from([ix.program]), bytesVec(ix.accounts), bytesVec(ix.data)]))),
    vec(m.alts.map((a) => Buffer.concat([key(a), bytesVec([0]), bytesVec([])]))),
    Buffer.alloc(o.slack ?? 0),
  ]);
}
const withProposal = (accounts, vt = vaultTransactionAccount(), owner = SQUADS_V4_PROGRAM) => ({ ...accounts, [VT]: { owner, data: vt } });
const before = ["--proposal", MULTISIG, String(INDEX), "--program", PROGRAM, "--hash", H, "--expect", VAULT, "--spill", SPILL, "--rpc", "http://rpc"];
const honest = () => withProposal(chain(bufferAccount(REVIEWED, VAULT)));

test("the hash is solana-verify's: sha256 with trailing zero bytes trimmed, so a padded buffer hashes like the file", async () => {
  assert.equal(binaryHash(Buffer.concat([REVIEWED, Buffer.alloc(1000)])), createHash("sha256").update(REVIEWED).digest("hex"));
  const b = await readBuffer("http://rpc", BUFFER, fakeRpc(chain(bufferAccount(REVIEWED, VAULT))));
  assert.equal(b.authority, VAULT);
  assert.equal(b.hash, H);
});

test("the VaultTransaction decoder and seeds read a live Squads v4 account (mainnet-beta, 2026-12-03, Addendum 17)", () => {
  // BHkb2wxQ8W6AAjGsGusGdb2ucNhPF4fWFxooFSALHxCM, read at slot 476,985,502: someone else's proposal, used only as bytes
  const live = Buffer.from("qPqiZFEOos+xtP4O8mhaza0IYIGGvQ8/vlhva/nPwyKPpR2TdrVkHJjFz/Bzz+VjeKZd3K0FsdJLxpd9zIP/ZmKYQ+pnk5TJiAAAAAAAAAD8AP8AAAAAAQECBQAAAJOAqz1pLLFwvdxNFa6kwGOpY8Gf1wiQNg+p8r9Kfcycxss8G9iEQllwkwilhhO1cCZuVIQe2g+HQobd1NCfy1W9IopHm6uGuYf5nHdKG29ost63VBbfhUHsWIqIOwLIqowRiLNP/H/j/KA7stqhGCezdiodCWBTsJx5JmnW0a4yAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAAAAAwQAAAAAAQIEaQAAACCA78H0gMVhWvP7Zz1CKH6ZPan7w1BrbkHfoylQggwubAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA0AcAAIBwAAAeAMgAAAAAAADodkgXAAAAALod0gUAAAAA0O2QLgAAAAAAAAA=", "base64");
  const vt = decodeVaultTransaction(live);
  assert.equal(vt.multisig, "CxhEXCG2iBxj8UEWWL72T4UsmJCfRiVwJZhN3FntCvr7");
  assert.equal(vt.index, 136n);
  assert.equal(squadsTransactionPda(vt.multisig, vt.index), "BHkb2wxQ8W6AAjGsGusGdb2ucNhPF4fWFxooFSALHxCM", "the seeds give the account's own address");
  assert.equal(vt.vaultIndex, 0);
  assert.equal(vt.message.accountKeys.length, 5);
  assert.equal(vt.message.instructions.length, 1);
  assert.equal(vt.message.addressTableLookups.length, 0);
  assert.throws(() => decodeVaultTransaction(live.subarray(0, 200)), /truncated/);
  assert.throws(() => decodeVaultTransaction(Buffer.concat([MULTISIG_DISCRIMINATOR, live.subarray(8)])), /discriminator/);
});

test("RT-20261126-18: a proposal that is one Upgrade of the program, by the vault, from a vault-owned buffer holding the reviewed build MATCHes", async () => {
  const r = await run(before, honest());
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /^MATCH:/m);
  assert.ok(r.text.includes(VT), "names the VaultTransaction it read");
  assert.match(r.text, new RegExp(`from buffer +${BUFFER}`));
  const viaSo = await run(["--proposal", MULTISIG, String(INDEX), "--program", PROGRAM, "--so", "target/deploy/oilskin.so", "--expect", VAULT, "--spill", SPILL, "--buffer", BUFFER, "--rpc", "http://rpc"], honest());
  assert.equal(viaSo.code, 0, viaSo.text);
  const trailing = await run(before, withProposal(chain(bufferAccount(REVIEWED, VAULT)), vaultTransactionAccount({ slack: 40 })));
  assert.equal(trailing.code, 0, "bytes past the message (an over-allocated account) are ignored");
});

test("RT-20261126-18 triage bypass: the proposal upgrades from a second, poisoned, vault-owned buffer — REFUSED whether or not the announced buffer is named", async () => {
  const accounts = withProposal(
    { ...chain(bufferAccount(REVIEWED, VAULT)), [BUFFER_2]: { owner: BPF_UPGRADEABLE_LOADER, data: bufferAccount(POISONED, VAULT) } },
    vaultTransactionAccount({ message: upgradeMessage({ buffer: BUFFER_2 }) })
  );
  const announced = await run([...before, "--buffer", BUFFER], accounts);
  assert.equal(announced.code, 1, announced.text);
  assert.match(announced.text, new RegExp(`proposal upgrades from ${BUFFER_2}, not the announced buffer ${BUFFER}`));
  const bare = await run(before, accounts);
  assert.equal(bare.code, 1, bare.text);
  assert.match(bare.text, /buffer the proposal upgrades from does not hold the reviewed build/);
  // and the announced-buffer check of old is refused outright: it says nothing about the proposal
  const old = await run(["--buffer", BUFFER, "--hash", H, "--expect", VAULT, "--multisig", MULTISIG, "--rpc", "http://rpc"], accounts);
  assert.equal(old.code, 1);
  assert.match(old.text, /a buffer alone proves nothing/);
});

test("RT-20261126-18: a proposal that is anything but one loader Upgrade of this program by the vault is REFUSED by name", async () => {
  const OTHER = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
  const cases = [
    [{ extra: [{ program: 7, accounts: [3, 4, 0], data: Buffer.from([5, 0, 0, 0]) }] }, /holds 2 instructions/],
    [{ data: Buffer.from([4, 0, 0, 0]) }, /is not Upgrade/],
    [{ data: Buffer.from([3, 0, 0, 0, 0]) }, /is not Upgrade/],
    [{ programIndex: 4 }, /not the BPF upgradeable loader/],
    [{ programIndex: 9 }, /out of range/],
    [{ accounts: [1, 2, 3, 4, 5, 0] }, /names 6 accounts, not 7/],
    [{ accounts: [1, 2, 3, 4, 5, 6, 12] }, /outside its account keys/],
    [{ keys: [VAULT, programDataAddress(PROGRAM), OTHER, BUFFER, SPILL, SYSVAR_RENT, SYSVAR_CLOCK, BPF_UPGRADEABLE_LOADER] }, new RegExp(`upgrades program ${OTHER}`)],
    [{ keys: [VAULT, OTHER, PROGRAM, BUFFER, SPILL, SYSVAR_RENT, SYSVAR_CLOCK, BPF_UPGRADEABLE_LOADER] }, /ProgramData is/],
    [{ keys: [VAULT, programDataAddress(PROGRAM), PROGRAM, BUFFER, SPILL, OTHER, SYSVAR_CLOCK, BPF_UPGRADEABLE_LOADER] }, /Rent and Clock sysvars/],
    [{ keys: [WRITER, programDataAddress(PROGRAM), PROGRAM, BUFFER, SPILL, SYSVAR_RENT, SYSVAR_CLOCK, BPF_UPGRADEABLE_LOADER] }, /authority is .* not the vault/],
    [{ numSigners: 0 }, /not a signer/],
    [{ alts: [OTHER] }, /address lookup table/],
  ];
  for (const [o, why] of cases) {
    const r = await run(before, withProposal(chain(bufferAccount(REVIEWED, VAULT)), vaultTransactionAccount({ message: upgradeMessage(o) })));
    assert.equal(r.code, 1, `${JSON.stringify(o)}: ${r.text}`);
    assert.match(r.text, why);
    assert.match(r.text, /Do not approve/);
  }
});

test("RT-20261126-18: no proposal yet, a proposal of another multisig, index or vault, or bad arguments are REFUSED", async () => {
  const none = await run(before, chain(bufferAccount(REVIEWED, VAULT)));
  assert.equal(none.code, 1);
  assert.match(none.text, /Run this after the proposal is created/);
  const otherMs = await run(before, withProposal(chain(bufferAccount(REVIEWED, VAULT)), vaultTransactionAccount({ multisig: WRITER })));
  assert.equal(otherMs.code, 1);
  assert.match(otherMs.text, /belongs to multisig/);
  const otherIndex = await run(before, withProposal(chain(bufferAccount(REVIEWED, VAULT)), vaultTransactionAccount({ index: 8n })));
  assert.equal(otherIndex.code, 1);
  assert.match(otherIndex.text, /is transaction 8, not 7/);
  const otherVault = await run(before, withProposal(chain(bufferAccount(REVIEWED, VAULT)), vaultTransactionAccount({ vaultIndex: 1 })));
  assert.equal(otherVault.code, 1);
  assert.match(otherVault.text, /runs as vault 1, not vault 0/);
  await assert.rejects(main(before, fakeRpc(withProposal(chain(bufferAccount(REVIEWED, VAULT)), vaultTransactionAccount(), SYSTEM)), () => {}), /not Squads v4/);
  await assert.rejects(main(before, fakeRpc(withProposal(chain(bufferAccount(REVIEWED, VAULT)), vaultTransactionAccount({ discriminator: MULTISIG_DISCRIMINATOR }))), () => {}), /discriminator/);
  for (const argv of [
    ["--proposal", MULTISIG, "--program", PROGRAM, "--hash", H, "--expect", VAULT],
    ["--proposal", MULTISIG, "0", "--program", PROGRAM, "--hash", H, "--expect", VAULT],
    ["--proposal", MULTISIG, "18446744073709551616", "--program", PROGRAM, "--hash", H, "--expect", VAULT],
    ["--proposal", "not-a-key", "7", "--program", PROGRAM, "--hash", H, "--expect", VAULT],
  ]) {
    const r = await run(argv, honest());
    assert.equal(r.code, 1, argv.join(" "));
    assert.match(r.text, /--proposal needs <squads multisig> <transaction index>/);
  }
  const noProgram = await run(["--proposal", MULTISIG, "7", "--hash", H, "--expect", VAULT], honest());
  assert.equal(noProgram.code, 1);
  assert.match(noProgram.text, /needs --program/);
  const noExpect = await run(["--proposal", MULTISIG, "7", "--program", PROGRAM, "--hash", H], honest());
  assert.equal(noExpect.code, 1);
  assert.match(noExpect.text, /needs --expect/);
  const msMismatch = await run([...before, "--multisig", WRITER], honest());
  assert.equal(msMismatch.code, 1);
  assert.match(msMismatch.text, /is not the proposal's multisig/);
  const noHash = await run(["--proposal", MULTISIG, "7", "--program", PROGRAM, "--expect", VAULT], honest());
  assert.equal(noHash.code, 1);
  assert.match(noHash.text, /reviewed build's hash/);
});

test("RT-20261126-18 review: the Upgrade's spill account must be the one named by --spill — a member who proposes cannot send the buffer's rent to themselves", async () => {
  // On execution the loader pays the buffer's whole balance (its rent-exempt lamports, several SOL for this program)
  // to the spill account, so a member with Initiate permission who names their own address there is paid by the vault.
  const THIEF = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
  const thieving = withProposal(
    chain(bufferAccount(REVIEWED, VAULT)),
    vaultTransactionAccount({ message: upgradeMessage({ keys: [VAULT, programDataAddress(PROGRAM), PROGRAM, BUFFER, THIEF, SYSVAR_RENT, SYSVAR_CLOCK, BPF_UPGRADEABLE_LOADER] }) })
  );
  const r = await run(before, thieving);
  assert.equal(r.code, 1, r.text);
  assert.match(r.text, new RegExp(`the proposal's spill account is ${THIEF}, not ${SPILL}`));
  assert.match(r.text, /Do not approve/);
  assert.doesNotMatch(r.text, /^MATCH/m);
  // --spill is required with --proposal, and must be a key
  const noSpill = await run(before.filter((a, i) => a !== "--spill" && before[i - 1] !== "--spill"), honest());
  assert.equal(noSpill.code, 1, noSpill.text);
  assert.match(noSpill.text, /--proposal needs --spill/);
  const badSpill = await run([...before.slice(0, -2).filter((a, i) => a !== "--spill" && before[i - 1] !== "--spill"), "--spill", "not-a-key", "--rpc", "http://rpc"], honest());
  assert.equal(badSpill.code, 1, badSpill.text);
  assert.match(badSpill.text, /--proposal needs --spill/);
  // the vault itself is an acceptable spill when that is what the members agreed
  const toVault = await run(
    [...before.filter((a, i) => a !== "--spill" && before[i - 1] !== "--spill"), "--spill", VAULT],
    withProposal(chain(bufferAccount(REVIEWED, VAULT)), vaultTransactionAccount({ message: upgradeMessage({ keys: [VAULT, programDataAddress(PROGRAM), PROGRAM, BUFFER, VAULT, SYSVAR_RENT, SYSVAR_CLOCK, BPF_UPGRADEABLE_LOADER] }) }))
  );
  assert.equal(toVault.code, 0, toVault.text);
  assert.match(toVault.text, new RegExp(`spill account +${VAULT}`));
});

test("RT-20261126-18: the proposal's buffer poisoned, still held by its writer, or a multisig with no time lock or a non-vault target is REFUSED", async () => {
  const poisoned = await run(before, withProposal(chain(bufferAccount(POISONED, VAULT))));
  assert.equal(poisoned.code, 1);
  assert.match(poisoned.text, /does not hold the reviewed build/);
  const writerHeld = await run(before, withProposal(chain(bufferAccount(REVIEWED, WRITER))));
  assert.equal(writerHeld.code, 1);
  assert.match(writerHeld.text, /its writer could still change the bytes/);
  const noLock = await run(before, withProposal(chain(bufferAccount(REVIEWED, VAULT), 0)));
  assert.equal(noLock.code, 1);
  assert.match(noLock.text, /time lock 0/);
  const notVault = await run(["--proposal", MULTISIG, "7", "--program", PROGRAM, "--hash", H, "--expect", WRITER, "--spill", SPILL, "--rpc", "http://rpc"], honest());
  assert.equal(notVault.code, 1);
  assert.match(notVault.text, /is not vault 0/);
  const notABuffer = honest();
  notABuffer[BUFFER] = { owner: SYSTEM, data: Buffer.alloc(0) };
  await assert.rejects(main(before, fakeRpc(notABuffer), () => {}), /not the BPF upgradeable loader/);
});

test("after execution: --program compares the deployed ProgramData with the reviewed hash; --so alone prints the build's hash", async () => {
  const accounts = {
    [PROGRAM]: { owner: BPF_UPGRADEABLE_LOADER, executable: true, data: Buffer.concat([Buffer.from([2, 0, 0, 0]), key(PROGRAMDATA)]) },
    [PROGRAMDATA]: { owner: BPF_UPGRADEABLE_LOADER, data: programDataAccount(REVIEWED, VAULT) },
  };
  const ok = await run(["--program", PROGRAM, "--hash", H, "--rpc", "http://rpc"], accounts);
  assert.equal(ok.code, 0, ok.text);
  const bad = await run(["--program", PROGRAM, "--hash", binaryHash(POISONED), "--rpc", "http://rpc"], accounts);
  assert.equal(bad.code, 1);
  assert.match(bad.text, /not the reviewed build/);
  const local = await run(["--so", "target/deploy/oilskin.so"], {});
  assert.equal(local.code, 0);
  assert.ok(local.text.includes(H));
  const mismatch = await run(["--so", "target/deploy/oilskin.so", "--hash", binaryHash(POISONED)], {});
  assert.equal(mismatch.code, 1);
  assert.equal((await run(["--hash", "nothex"], {})).code, 1);
  assert.equal((await run([], {})).code, 1, "usage");
});
