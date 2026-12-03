// The hand-over script against a fake RPC: the loader layouts decoded, the vault PROVEN to be a Squads v4 vault by
// derivation from a multisig read on chain (RT-20261126-16), the command printed only when the hand-over is
// pending, DONE only after the vault check, refusals by name. No network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { base58, BPF_UPGRADEABLE_LOADER, checkSquadsVault, decodeMultisig, handoverCommand, main, MULTISIG_DISCRIMINATOR, readUpgradeAuthority, squadsVaultPda, SQUADS_V3_PROGRAM, SQUADS_V4_PROGRAM } from "../scripts/authority.mjs";

const PROGRAM = "Gw2UE3MixYgA8c7nLZC9UF2z3z5dWfzrFW7ESmi5Scog";
const MULTISIG = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const VAULT = squadsVaultPda(MULTISIG, 0);
const DEPLOYER = "A11EznxnJM3JrjUvAq16wqoVyPRNz522mdQm6mSmzMeR";
const SYSTEM = "11111111111111111111111111111111";

/** Decode base58 (test-only helper; the script never needs to decode). */
function fromBase58(s) {
  const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let n = 0n;
  for (const c of s) n = n * 58n + BigInt(A.indexOf(c));
  const out = [];
  while (n > 0n) {
    out.unshift(Number(n % 256n));
    n /= 256n;
  }
  for (const c of s) {
    if (c !== "1") break;
    out.unshift(0);
  }
  return Buffer.from(out);
}
const programAccount = (programData) => Buffer.concat([Buffer.from([2, 0, 0, 0]), fromBase58(programData)]);
const programDataAccount = (slot, authority) => {
  const b = Buffer.alloc(45);
  b.writeUInt32LE(3, 0);
  b.writeBigUInt64LE(BigInt(slot), 4);
  if (authority) {
    b[12] = 1;
    fromBase58(authority).copy(b, 13);
  }
  return b;
};
const PROGRAMDATA = base58(Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 37 + 11) % 256)));

function fakeRpc(accounts) {
  const calls = [];
  const f = async (_url, init) => {
    const req = JSON.parse(init.body);
    calls.push(req.params[0]);
    const a = accounts[req.params[0]];
    const value = a ? { owner: a.owner, executable: !!a.executable, lamports: a.lamports ?? 1, data: [a.data.toString("base64"), "base64"] } : null;
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { context: { slot: 446_600_000 }, value } }));
  };
  return { fetch: f, calls };
}

test("base58 of 32 bytes matches the known encodings", () => {
  assert.equal(base58(fromBase58(PROGRAM)), PROGRAM);
  assert.equal(base58(fromBase58(SQUADS_V4_PROGRAM)), SQUADS_V4_PROGRAM);
  assert.equal(base58(Buffer.alloc(32)), SYSTEM);
});

test("reads the loader's Program → ProgramData chain and the Option<Pubkey> authority; NONE means immutable", async () => {
  const held = fakeRpc({ [PROGRAM]: { owner: BPF_UPGRADEABLE_LOADER, executable: true, data: programAccount(PROGRAMDATA) }, [PROGRAMDATA]: { owner: BPF_UPGRADEABLE_LOADER, data: programDataAccount(447_000_000, DEPLOYER) } });
  const a = await readUpgradeAuthority("http://rpc", PROGRAM, held.fetch);
  assert.deepEqual(a, { programId: PROGRAM, programData: PROGRAMDATA, lastDeploySlot: 447_000_000, upgradeAuthority: DEPLOYER, readSlot: 446_600_000 });
  assert.deepEqual(held.calls, [PROGRAM, PROGRAMDATA]);
  const immutable = fakeRpc({ [PROGRAM]: { owner: BPF_UPGRADEABLE_LOADER, executable: true, data: programAccount(PROGRAMDATA) }, [PROGRAMDATA]: { owner: BPF_UPGRADEABLE_LOADER, data: programDataAccount(178_977_035, null) } });
  assert.equal((await readUpgradeAuthority("http://rpc", PROGRAM, immutable.fetch)).upgradeAuthority, null);
});

test("refusals by name: absent, not executable, a non-upgradeable loader, a malformed layout, a bad key", async () => {
  await assert.rejects(readUpgradeAuthority("http://rpc", PROGRAM, fakeRpc({}).fetch), /account absent/);
  await assert.rejects(readUpgradeAuthority("http://rpc", PROGRAM, fakeRpc({ [PROGRAM]: { owner: BPF_UPGRADEABLE_LOADER, executable: false, data: programAccount(PROGRAMDATA) } }).fetch), /not executable/);
  await assert.rejects(readUpgradeAuthority("http://rpc", PROGRAM, fakeRpc({ [PROGRAM]: { owner: "BPFLoader2111111111111111111111111111111111", executable: true, data: Buffer.alloc(10) } }).fetch), /not the BPF upgradeable loader/);
  await assert.rejects(readUpgradeAuthority("http://rpc", PROGRAM, fakeRpc({ [PROGRAM]: { owner: BPF_UPGRADEABLE_LOADER, executable: true, data: Buffer.alloc(36) } }).fetch), /unexpected Program account layout/);
  await assert.rejects(readUpgradeAuthority("http://rpc", "not-a-key", fakeRpc({}).fetch), /not a base58 key/);
});

/** A Squads v4 Multisig account as Borsh lays it out (`decodeMultisig`'s header comment). */
function multisigAccount({ configAuthority = SYSTEM, threshold = 2, timeLock = 3_600, rentCollector = null, members = [[DEPLOYER, 7], [PROGRAM, 7], [MULTISIG, 7]] } = {}) {
  const parts = [MULTISIG_DISCRIMINATOR, fromBase58(MULTISIG), fromBase58(configAuthority).length === 32 ? fromBase58(configAuthority) : Buffer.alloc(32)];
  const nums = Buffer.alloc(2 + 4 + 8 + 8);
  nums.writeUInt16LE(threshold, 0);
  nums.writeUInt32LE(timeLock, 2);
  parts.push(nums);
  parts.push(rentCollector ? Buffer.concat([Buffer.from([1]), fromBase58(rentCollector)]) : Buffer.from([0]));
  parts.push(Buffer.from([254])); // bump
  const len = Buffer.alloc(4);
  len.writeUInt32LE(members.length, 0);
  parts.push(len);
  for (const [k, p] of members) parts.push(fromBase58(k), Buffer.from([p]));
  return Buffer.concat(parts);
}
const squadsChain = (opts) => ({ [MULTISIG]: { owner: SQUADS_V4_PROGRAM, data: multisigAccount(opts) } });

test("the Squads ids and seeds are the read ones: v4 is SQDS4…, SMPL… is v3; the vault is the PDA [multisig, ms, vault, i]", () => {
  assert.equal(SQUADS_V4_PROGRAM, "SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf");
  assert.equal(SQUADS_V3_PROGRAM, "SMPLecH534NA9acpos4G6x7uf3LWbCAwZQE9e8ZekMu");
  assert.notEqual(squadsVaultPda(MULTISIG, 0), squadsVaultPda(MULTISIG, 1));
  const d = decodeMultisig(multisigAccount({ threshold: 3, timeLock: 86_400, rentCollector: DEPLOYER }));
  assert.equal(d.threshold, 3);
  assert.equal(d.timeLock, 86_400);
  assert.equal(d.rentCollector, DEPLOYER);
  assert.equal(d.configAuthority, SYSTEM);
  assert.deepEqual(d.members.map((m) => m.key), [DEPLOYER, PROGRAM, MULTISIG]);
  assert.throws(() => decodeMultisig(Buffer.alloc(200)), /discriminator/);
});

test("RT-20261126-16: a funded system account is not a Squads vault — only vault i of a real, autonomous, ≥ 2-of-n v4 multisig passes", async () => {
  const ok = await checkSquadsVault("http://rpc", VAULT, MULTISIG, 0, fakeRpc(squadsChain()).fetch);
  assert.equal(ok.ok, true, ok.reason);
  // The attack: any funded system account named as --expect (a hot key's twin, a typo that exists).
  const hot = "7Y5m2Jd3Q3s7VqkY9iZ8Y4cV7c3d9RrXk2wLp1nQ4bBz";
  const funded = await checkSquadsVault("http://rpc", hot, MULTISIG, 0, fakeRpc({ ...squadsChain(), [hot]: { owner: SYSTEM, data: Buffer.alloc(0), lamports: 5_000_000 } }).fetch);
  assert.equal(funded.ok, false);
  assert.match(funded.reason, /is not vault 0 of multisig/);
  // The multisig's own address, another index, a v3 multisig, a foreign owner, an absent multisig.
  assert.match((await checkSquadsVault("http://rpc", MULTISIG, MULTISIG, 0, fakeRpc(squadsChain()).fetch)).reason, /is not vault 0/);
  assert.match((await checkSquadsVault("http://rpc", VAULT, MULTISIG, 1, fakeRpc(squadsChain()).fetch)).reason, /is not vault 1/);
  assert.match((await checkSquadsVault("http://rpc", VAULT, MULTISIG, 0, fakeRpc({ [MULTISIG]: { owner: SQUADS_V3_PROGRAM, data: multisigAccount() } }).fetch)).reason, /Squads v3/);
  assert.match((await checkSquadsVault("http://rpc", VAULT, MULTISIG, 0, fakeRpc({ [MULTISIG]: { owner: SYSTEM, data: Buffer.alloc(0) } }).fetch)).reason, /not Squads v4/);
  assert.match((await checkSquadsVault("http://rpc", VAULT, MULTISIG, 0, fakeRpc({}).fetch)).reason, /absent/);
  // A multisig that is one key in disguise: controlled, 1-of-n, or too few voters.
  assert.match((await checkSquadsVault("http://rpc", VAULT, MULTISIG, 0, fakeRpc(squadsChain({ configAuthority: DEPLOYER })).fetch)).reason, /controlled multisig/);
  assert.match((await checkSquadsVault("http://rpc", VAULT, MULTISIG, 0, fakeRpc(squadsChain({ threshold: 1 })).fetch)).reason, /threshold 1/);
  assert.match((await checkSquadsVault("http://rpc", VAULT, MULTISIG, 0, fakeRpc(squadsChain({ threshold: 2, members: [[DEPLOYER, 7], [PROGRAM, 1]] })).fetch)).reason, /1 voting members/);
  // RT-20261126-18: no time lock means an approved upgrade executes at once.
  assert.match((await checkSquadsVault("http://rpc", VAULT, MULTISIG, 0, fakeRpc(squadsChain({ timeLock: 0 })).fetch)).reason, /time lock 0/);
  // A vault address holding something other than lamports is not a vault.
  assert.match((await checkSquadsVault("http://rpc", VAULT, MULTISIG, 0, fakeRpc({ ...squadsChain(), [VAULT]: { owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", data: Buffer.alloc(165) } }).fetch)).reason, /system-owned PDA/);
  assert.equal((await checkSquadsVault("http://rpc", "nope", MULTISIG, 0, fakeRpc({}).fetch)).ok, false);
});

test("main: PENDING prints the exact set-upgrade-authority command and exits 2; DONE exits 0; an immutable program or a bad vault exits 1; nothing is ever sent", async () => {
  const lines = [];
  const out = (l) => lines.push(l);
  const argv = ["--program", PROGRAM, "--expect", VAULT, "--multisig", MULTISIG, "--rpc", "http://rpc"];
  const chain = { [PROGRAM]: { owner: BPF_UPGRADEABLE_LOADER, executable: true, data: programAccount(PROGRAMDATA) }, [PROGRAMDATA]: { owner: BPF_UPGRADEABLE_LOADER, data: programDataAccount(447_000_000, DEPLOYER) }, ...squadsChain() };
  const rpc1 = fakeRpc(chain);
  assert.equal(await main(argv, rpc1.fetch, out), 2);
  assert.ok(lines.some((l) => l.includes("PENDING")));
  assert.ok(lines.some((l) => l.trim() === handoverCommand(PROGRAM, VAULT, "http://rpc")));
  assert.equal(handoverCommand(PROGRAM, VAULT, "http://rpc"), `solana program set-upgrade-authority ${PROGRAM} --new-upgrade-authority ${VAULT} --skip-new-upgrade-authority-signer-check --url http://rpc`);
  assert.ok(rpc1.calls.every((c) => typeof c === "string"), "only getAccountInfo reads");
  const done = fakeRpc({ ...chain, [PROGRAMDATA]: { owner: BPF_UPGRADEABLE_LOADER, data: programDataAccount(447_000_001, VAULT) } });
  lines.length = 0;
  assert.equal(await main(argv, done.fetch, out), 0);
  assert.ok(lines.some((l) => l.startsWith("DONE")));
  const immutable = fakeRpc({ ...chain, [PROGRAMDATA]: { owner: BPF_UPGRADEABLE_LOADER, data: programDataAccount(1, null) } });
  assert.equal(await main(argv, immutable.fetch, out), 1);
  const badVault = fakeRpc({ [PROGRAM]: chain[PROGRAM], [PROGRAMDATA]: chain[PROGRAMDATA] });
  assert.equal(await main(argv, badVault.fetch, out), 1);
  assert.equal(await main([], fakeRpc({}).fetch, out), 1, "usage");
  assert.equal(await main(["--program", PROGRAM, "--rpc", "http://rpc"], fakeRpc(chain).fetch, out), 0, "read-only mode without --expect");
  lines.length = 0;
  assert.equal(await main(["--program", PROGRAM, "--expect", VAULT, "--rpc", "http://rpc"], fakeRpc(chain).fetch, out), 1, "--expect without --multisig");
  assert.ok(lines.some((l) => /needs --multisig/.test(l)));
});

test("RT-20261126-16: DONE is never reported before the vault check — an authority already on a hot key named as --expect is REFUSED, not DONE", async () => {
  const hot = "7Y5m2Jd3Q3s7VqkY9iZ8Y4cV7c3d9RrXk2wLp1nQ4bBz";
  const lines = [];
  const chain = { [PROGRAM]: { owner: BPF_UPGRADEABLE_LOADER, executable: true, data: programAccount(PROGRAMDATA) }, [PROGRAMDATA]: { owner: BPF_UPGRADEABLE_LOADER, data: programDataAccount(447_000_000, hot) }, [hot]: { owner: SYSTEM, data: Buffer.alloc(0), lamports: 1 }, ...squadsChain() };
  assert.equal(await main(["--program", PROGRAM, "--expect", hot, "--multisig", MULTISIG, "--rpc", "http://rpc"], fakeRpc(chain).fetch, (l) => lines.push(l)), 1);
  assert.ok(!lines.some((l) => l.startsWith("DONE")), lines.join("\n"));
  assert.ok(lines.some((l) => l.startsWith("REFUSED")));
});
