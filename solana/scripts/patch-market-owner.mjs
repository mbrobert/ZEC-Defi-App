// Localnet ZCASH-market fixture with a TEST owner (read-only against mainnet; writes a JSON file
// solana-test-validator loads with --account). Used only by the farm localnet (RT-20261124-27):
//
//   node scripts/patch-market-owner.mjs --out fixtures-farm --owner <pubkey>
//       → fixtures-farm/market-patched.json : lending market GBJ3bz…Eowd with lendingMarketOwner (offset 24) and
//                                             lendingMarketOwnerCached (offset 56) set to a local test key, so a
//                                             spec can run the market owner's own `init_farms_for_reserve`.
//
// LendingMarket layout (klend-sdk 12.0.0 `@codegen/klend/accounts/LendingMarket.js`): 8-byte discriminator
// [246,114,50,98,72,157,28,120], version u64 at 8, bumpSeed u64 at 16, lendingMarketOwner at 24,
// lendingMarketOwnerCached at 56. Only the pubkey is passed in; this script never reads a keypair.
import { mkdirSync, writeFileSync } from "node:fs";
import { PublicKey } from "@solana/web3.js";

const RPC_URL = process.env.SOLANA_RPC_URL ?? "https://api.mainnet-beta.solana.com";
const argv = process.argv.slice(2);
const opt = (name, dflt) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : dflt; };
const outDir = opt("--out", "fixtures");
const owner = opt("--owner", null);
if (!owner) {
  console.error("pass --owner <pubkey> (the local test market owner)");
  process.exit(2);
}
mkdirSync(outDir, { recursive: true });

const MARKET = "GBJ3bzUiMfwC9ugaF3MM68EXMDyTUb5UryRRAcVjEowd";
const KLEND = "KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD";
const DISC = Buffer.from([246, 114, 50, 98, 72, 157, 28, 120]);

const r = await fetch(RPC_URL, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAccountInfo", params: [MARKET, { encoding: "base64", commitment: "finalized" }] }),
});
const j = await r.json();
if (j.error || !j.result?.value) throw new Error(`getAccountInfo ${MARKET}: ${JSON.stringify(j.error ?? "no account")}`);
const v = j.result.value;
if (v.owner !== KLEND) throw new Error(`${MARKET} is owned by ${v.owner}, not klend`);
const data = Buffer.from(v.data[0], "base64");
if (!data.subarray(0, 8).equals(DISC)) throw new Error(`${MARKET} does not carry the LendingMarket discriminator`);
const pk = new PublicKey(owner).toBuffer(); // validates base58 / 32 bytes
pk.copy(data, 24);
pk.copy(data, 56);
// rentEpoch is written as 0: the validator rejects u64::MAX in an --account file.
const json = { pubkey: MARKET, account: { lamports: v.lamports, data: [data.toString("base64"), "base64"], owner: v.owner, executable: false, rentEpoch: 0, space: data.length } };
writeFileSync(`${outDir}/market-patched.json`, JSON.stringify(json, null, 2));
console.log(`wrote ${outDir}/market-patched.json (${MARKET}, ${data.length} bytes); market owner set to ${owner} (local test key)`);
