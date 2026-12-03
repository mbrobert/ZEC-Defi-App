// RT-20261126-18: the upgrade check (solana/scripts/upgrade-check.mjs) against a fake RPC. Before any Squads member
// approves, the buffer must already belong to the vault and hold exactly the reviewed build; after execution, the
// program must run it. No network, no keys.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { BPF_UPGRADEABLE_LOADER, MULTISIG_DISCRIMINATOR, SQUADS_V4_PROGRAM, squadsVaultPda } from "../scripts/authority.mjs";
import { BUFFER_METADATA_SIZE, binaryHash, main, readBuffer } from "../scripts/upgrade-check.mjs";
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
const before = ["--buffer", BUFFER, "--hash", H, "--expect", VAULT, "--multisig", MULTISIG, "--rpc", "http://rpc"];

test("the hash is solana-verify's: sha256 with trailing zero bytes trimmed, so a padded buffer hashes like the file", async () => {
  assert.equal(binaryHash(Buffer.concat([REVIEWED, Buffer.alloc(1000)])), createHash("sha256").update(REVIEWED).digest("hex"));
  const b = await readBuffer("http://rpc", BUFFER, fakeRpc(chain(bufferAccount(REVIEWED, VAULT))));
  assert.equal(b.authority, VAULT);
  assert.equal(b.hash, H);
});

test("RT-20261126-18: a buffer holding the reviewed build, owned by the vault of a time-locked 2-of-n v4 multisig, MATCHes (exit 0)", async () => {
  const r = await run(before, chain(bufferAccount(REVIEWED, VAULT)));
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /^MATCH:/m);
  const viaSo = await run(["--buffer", BUFFER, "--so", "target/deploy/oilskin.so", "--expect", VAULT, "--multisig", MULTISIG, "--rpc", "http://rpc"], chain(bufferAccount(REVIEWED, VAULT)));
  assert.equal(viaSo.code, 0, viaSo.text);
});

test("RT-20261126-18: a poisoned buffer, a buffer its writer still controls, or a multisig with no time lock is REFUSED", async () => {
  const poisoned = await run(before, chain(bufferAccount(POISONED, VAULT)));
  assert.equal(poisoned.code, 1);
  assert.match(poisoned.text, /does not hold the reviewed build/);
  const writerHeld = await run(before, chain(bufferAccount(REVIEWED, WRITER)));
  assert.equal(writerHeld.code, 1);
  assert.match(writerHeld.text, /its writer could still change the bytes/);
  const noLock = await run(before, chain(bufferAccount(REVIEWED, VAULT), 0));
  assert.equal(noLock.code, 1);
  assert.match(noLock.text, /time lock 0/);
  const notVault = await run(["--buffer", BUFFER, "--hash", H, "--expect", WRITER, "--multisig", MULTISIG, "--rpc", "http://rpc"], chain(bufferAccount(REVIEWED, WRITER)));
  assert.equal(notVault.code, 1);
  assert.match(notVault.text, /is not vault 0/);
  const noHash = await run(["--buffer", BUFFER, "--expect", VAULT, "--multisig", MULTISIG], chain(bufferAccount(REVIEWED, VAULT)));
  assert.equal(noHash.code, 1);
  assert.match(noHash.text, /reviewed build's hash/);
  const notABuffer = chain(bufferAccount(REVIEWED, VAULT));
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
