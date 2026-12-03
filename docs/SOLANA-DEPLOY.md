# Solana deploy and the Squads hand-over — runbook (2026-09-13; pre-flight re-read 2026-11-26; nothing deployed yet)

The founder runs every signing step here, in his terminal, with his keys (`CLAUDE.md` rule 1). Claude Code's
part is the read-only checks and this page. Abbreviations: PDA = program-derived address; IDL = interface
definition language (the program's public interface, `solana/idl/oilskin.json`); RPC = remote procedure call;
CU = compute units.

## 0. Why the upgrade authority matters more here than on Base

A Kamino obligation owned by the Oilskin Account PDA cannot be handed to the user's wallet (klend refuses it —
`SOLANA-ARCHITECTURE.md` §3, §12 (3), `BUILD-PLAN-2026-09-12.md` "The S3 finding"). Every exit goes through the
program. So whoever holds the program's **upgrade authority** is in the trust path for the user's *exit*, not
only for the keeper's protection: a frozen or maliciously upgraded program freezes every position with it.
Decision 2 (2026-09-12): the authority goes to a **Squads Protocol v4 multisig** at deploy; until that hand-over
a single deployer key holds it, and the copy says so (`RISKS.md` §22).

Squads Protocol v4's own program (`SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf`) is executable and
**immutable** on mainnet-beta — its ProgramData carries no upgrade authority (read 2026-12-03, slot 476,935,611;
`VERIFIED-SOLANA-FACTS.md` Addendum 13, which corrects Addendum 2: `SMPLecH5…ekMu` is Squads v3). The multisig
program cannot be changed under the vault that will hold our authority. On devnet the same id is still
upgradeable by Squads, which matters only for the rehearsal.

## 0b. Devnet: what a rehearsal there proves, and what it cannot (pre-flight, 2026-11-26)

Master plan stage 1 item 5 names "the founder's devnet deploy". Read against the code, a devnet deploy of
this build proves the deploy and the hand-over, and nothing a user does:

- **The program carries mainnet-beta's accounts.** `programs/oilskin/src/generated/addresses.rs` (generated from
  `@zyo/shared`) names the Kamino ZCASH lending market, its two reserves, the bridged ZEC mint, Scope's price
  account, mainnet USDC and Circle's USDC accounts. Read on devnet on 2026-11-26 (`VERIFIED-SOLANA-FACTS.md`
  Addendum 8): Kamino's lending program (klend), its farms program, both CCTP V2 programs (CCTP = Circle's
  Cross-Chain Transfer Protocol) with their token messenger, minter, Base-domain remote messenger and message
  transmitter, and Squads v4 are all there. The ZCASH market, both reserves, the ZEC mint, Scope's program and
  price account, and Circle's mainnet-USDC local-token, token-pair, custody and fee accounts are not. The
  mainnet USDC address on devnet is a plain system account, not a mint.
- **So no user action runs.** Every instruction needs an Account, and `init_account` calls Kamino's
  `init_obligation` on the ZCASH market (`instructions/init_account.rs:101`), which devnet does not have.
  `deposit_for_burn` would fail as well: it requires mainnet USDC and its local-token account by address
  (`instructions/deposit_for_burn.rs:51-54`).
- **The web cannot point at devnet.** `NEXT_PUBLIC_SOLANA_CLUSTER` accepts only `mainnet-beta` or `localnet`
  (`web/lib/solana/env.ts:9-11`); anything else is demo mode.
- **The keeper starts but has nothing to watch.** Observe-only, with
  `SOLANA_EXPECTED_GENESIS_HASH=EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG` (devnet's hash, Addendum 6), it
  passes its cluster check; there is no Account for it to read.

What a devnet run does prove, and is worth doing before mainnet: the build deploys (its size, the rent, the
deployer's balance); `authority.mjs` reads real loader accounts (§3); the Squads hand-over (§4) and a
Squads-proposed upgrade (§5) run end to end against Squads v4's own program, which is on devnet at the same
address; `anchor idl init` and `anchor idl fetch` work; and the lookup-table commands (§2b) run, although the
table then holds mainnet addresses that devnet lacks. Add `--url devnet` (or the devnet RPC) to every command
below, and record the run in `DEPLOYMENTS.md` as a rehearsal, as the Base Sepolia one is.

The cross-chain loop cannot run on devnet with this build (it names mainnet-beta's Kamino market, mints and
Circle accounts). The founder decided 2026-11-26 (master plan D35): no devnet variant is built; devnet is for
this deploy and the Squads rehearsal, and the loop's first crossing is a few dollars on mainnet-beta ↔ Base
after the audit.

## 1. Before anything is deployed

1. **The multisig exists first.** Create it in the Squads app (v4), with the members and threshold the founder
   decides (his call, not this page's) — the hand-over check refuses a threshold under 2, a "controlled"
   multisig (one whose config authority alone can change members and threshold), and a time lock of 0 (Squads'
   delay between approval and execution: without one an approved upgrade runs at once, before anyone can see it
   or warn users; its length is the founder's decision, RT-20261126-18). Write down the **multisig**
   account address and the **vault** address (vault 0 unless the app says otherwise): they are different accounts,
   and the vault is the one that becomes the authority. The check below derives the vault from the multisig with
   Squads' own seeds, so a typo, a funded system account or the multisig's own address cannot pass for the vault
   (RT-20261126-16).
2. **The build is the committed one.** `cd solana && anchor build && node scripts/sync-idl.mjs --check` must
   print "matches the build" for both IDLs; CI's `solana-program` job proves the same on every push.
3. **The program id.** `anchor keys sync` binds `declare_id!` and `Anchor.toml` to `target/deploy/oilskin-keypair.json`
   (gitignored, never read into a session). The localnet id `Gw2UE3MixYgA8c7nLZC9UF2z3z5dWfzrFW7ESmi5Scog` is
   that keypair's; the mainnet id is whatever keypair the founder deploys with — record it, do not assume it.
4. **The generated constants are current.** `node solana/scripts/gen-ladder.mjs --check` and
   `node solana/scripts/gen-addresses.mjs --check` (the ladder and every Kamino/Scope/token address the program
   hard-codes come from `packages/shared`, and the addresses were read live — `VERIFIED-SOLANA-FACTS.md`).
5. **The audit.** Decision 7: one audit for both modules, on a fixed commit hash, before any mainnet deploy
   (`AUDIT-SHORTLIST-2026-09.md`). This page does not change that order.

## 2. Deploy — the founder, his key

```bash
cd solana
anchor build
anchor deploy --provider.cluster mainnet --provider.wallet ~/.config/solana/<deployer>.json
# or, equivalently:
# solana program deploy target/deploy/oilskin.so --program-id target/deploy/oilskin-keypair.json --url <rpc> --keypair ~/.config/solana/<deployer>.json
```

The deployer key is the upgrade authority the moment the deploy lands. Record the build's hash with the commit it
was built from (`node solana/scripts/upgrade-check.mjs --so target/deploy/oilskin.so`), then confirm the chain runs
it: `node solana/scripts/upgrade-check.mjs --program <program id> --hash <that hash> --rpc <rpc>` (exit 0 = MATCH). `mock_scope` is **never** deployed to
mainnet (it exists only so the localnet can stamp Scope prices — `Anchor.toml` does not list it under
`[programs.mainnet]`; keep it that way).

## 2b. The address lookup table both cross-chain transactions need (2026-09-13)

`deposit_for_burn` and `receive_message` each carry more accounts than a legacy transaction holds — the burn
measured **1,422 bytes** and the delivery **1,264** against the 1,232 limit on localnet (`lookup-table.mjs`
header) — so both ride v0 transactions with an
address lookup table. One table, created once, covering Kamino's context and Circle's accounts.

**If Kamino moves a reserve's price feed** (RT-20261127-2: the program follows each reserve's own oracle config,
so nothing locks), the new feed is not in the table: `deposit_for_burn` carries it as an extra 32-byte account, and,
because the table is frozen (below), the lasting fix is a new table — create, extend, freeze, verify, then point
`CCTP_LOOKUP_TABLE` at it. The owner's instructions are legacy transactions and carry it directly (1 byte when
it repeats a key already present, 33 when new). `keeper_protect` is legacy while it fits (1,135 bytes today with
both farms on) and, once the oracles the reserves name push it past 1,232 bytes, the keeper sends it as v0 over
THIS table (RT-20261127-51, Next up 77): so `CCTP_LOOKUP_TABLE` is also what keeps keeper protection sendable
when Kamino adds a Pyth or Switchboard feed. Without a usable table an over-size protect is refused by name
(FAILED, logged), never a crash; the owner's withdraw and repay still fit (1,018 bytes in the same case).

```bash
# read-only: the exact 31 addresses and the commands below, filled in (--rpc sets the --url they carry)
node solana/scripts/lookup-table.mjs --rpc <url>
# the authority may be the deployer key while the table is built; the table holds no funds
solana address-lookup-table create --authority <AUTHORITY_KEYPAIR> --payer <PAYER_KEYPAIR> --url <url>
solana address-lookup-table extend <TABLE> --addresses <twelve per call, three calls — the script prints them> --url <url>
# then, a slot or two later: exit 3 = complete but not frozen (it prints the freeze command)
node solana/scripts/lookup-table.mjs --verify <TABLE> --rpc <url>
# freeze it — irreversible: no key can extend or deactivate it afterwards
solana address-lookup-table freeze <TABLE> --authority <AUTHORITY_KEYPAIR> --url <url>
node solana/scripts/lookup-table.mjs --verify <TABLE> --rpc <url>     # exit 0 = complete AND frozen, 1 = short, 2 = absent or deactivated, 3 = not frozen
```

**Freeze the table (RT-20261126-17).** Whoever holds a table's authority can deactivate it, and a deactivated
table stops every cross-chain transaction and every over-size `keeper_protect` that rides it. The lookup-table
program has no instruction to hand an authority to someone else; `freeze` clears it for good, and a frozen table
can be neither extended nor deactivated (solana-program/address-lookup-table `processor.rs`, read 2026-12-03). So the
deployer key keeps no power over the table, and `--verify` passes only once it is frozen. A table that later needs
another address is replaced, not extended.

The addresses are every static account of the burn and the delivery — the ones `docs/VERIFIED-SOLANA-FACTS.md`
Addenda 3 and 4 record (the two CCTP programs, the token messenger, minter, local token, the domain-6 remote
messenger, the transmitter, the token pair, the custody account, Circle's fee token account, both event
authorities) plus Kamino's market context and its `["lma", market]` authority — listed by the script from
`@zyo/shared`, never typed here (2026-09-25). Per-user and per-message accounts ride as static keys and are not
in the table; the script's header says which. Record the table in
`DEPLOYMENTS.md` and set it for the keeper as `CCTP_LOOKUP_TABLE`; **without it the keeper refuses a delivery
by name** rather than sending a transaction that cannot land. A table extension takes a slot or two to become
usable — extend, then wait, then use.

## 3. Verify what landed (read-only; anyone can run it)

```bash
node solana/scripts/authority.mjs --program <program id> --rpc <rpc>
```

It prints the ProgramData account, the last deploy slot and the current upgrade authority (the deployer at this
point), decoded from the BPF upgradeable loader's own account layouts — no SDK, no network beyond two
`getAccountInfo` reads. Then confirm the IDL the site and keeper carry is the deployed program's:
`anchor idl fetch <program id> --provider.cluster mainnet` (if the IDL account was initialised with
`anchor idl init`) or compare `solana program dump` output's hash with the built `.so`.

### 3b. The public reads to run after the deploy (pre-flight, 2026-11-26)

All read-only; any shell can run them, and each answer goes into `DEPLOYMENTS.md` with its date. `<rpc>` is the
cluster the deploy went to.

| # | Read | What it must show |
|---|---|---|
| 1 | `solana genesis-hash --url <rpc>` | the cluster you meant: mainnet-beta `5eykt4Us…2N9d`, devnet `EtWTRABZ…rZBG` (`VERIFIED-SOLANA-FACTS.md` Addendum 6) |
| 2 | `node solana/scripts/authority.mjs --program <program id> --rpc <rpc>` | the ProgramData address, the deploy slot, and the deployer as upgrade authority |
| 3 | `cd solana && node scripts/sync-idl.mjs --check` on the deployed commit | "matches the build"; that commit is `idlCommit` |
| 4 | `anchor idl fetch <program id> --provider.cluster <cluster>` (after `anchor idl init`) | the same instructions as `solana/idl/oilskin.json` |
| 5 | `node solana/scripts/lookup-table.mjs --verify <TABLE> --rpc <rpc>` | exit 0 (all 31 addresses present, authority NONE — frozen) |
| 6 | the keeper, observe-only (§4b), against `<rpc>` | its `cluster` log line with the hash from read 1, no refusal; the program id it names |
| 7 | `node solana/scripts/authority.mjs --program <program id> --expect <squads vault> --multisig <squads multisig> --rpc <rpc>` | each member's key and permissions, then PENDING before the hand-over; DONE after it (§4) |

On mainnet, before reads 5 and 6 mean anything, the generated constants must still match the chain:
`node solana/scripts/gen-addresses.mjs --check` proves the file matches `@zyo/shared`, not that the market and
reserves are unchanged on chain, so re-read them first as `VERIFIED-SOLANA-FACTS.md` did.

## 4. The hand-over

```bash
node solana/scripts/authority.mjs --program <program id> --expect <squads vault> --multisig <squads multisig> [--vault-index <n>] --expect-members <key>[:<mask>],<key>[:<mask>],… --rpc <rpc>
```

The script first proves the target: `--expect` must equal vault `n` (default 0) derived from `--multisig` with
Squads v4's seeds, and the multisig must be an account the Squads v4 program owns, autonomous, with a threshold of
at least 2 and at least that many voting members, and a time lock. It then prints every member's key and
permissions (initiate, vote, execute). `--expect-members` is the list the members agreed on, comma-separated;
`:<mask>` pins a member's permissions as Squads' bit mask (1 initiate + 2 vote + 4 execute, so 7 is all three).
Given the list, the script refuses unless the multisig's members are exactly those keys (and masks). Only then does
it report — DONE included.

- Exit **2 (PENDING)**: the vault is proven; the script prints the threshold, each member and its permissions, the
  time lock, and the exact command, which only the founder runs:

  ```bash
  solana program set-upgrade-authority <program id> --new-upgrade-authority <squads vault> --skip-new-upgrade-authority-signer-check --url <rpc>
  ```

  `--skip-new-upgrade-authority-signer-check` is required because a PDA cannot co-sign; that is exactly why the
  script proves the vault by derivation first.
- Exit **0 (DONE)**: the authority already is the proven vault. Run it once more after the transaction to see DONE.
- Exit **1**: a refusal by name (program not found, not upgradeable, immutable, no `--multisig`, the vault not
  derived from it, the multisig absent, owned by Squads v3 or anything else, controlled, under 2-of-n, with no
  time lock, or members that differ from `--expect-members`: one missing, one extra, or other permissions).
  Nothing to run.

Record in `DEPLOYMENTS.md` (Solana table): program id, ProgramData, deploy slot, the hand-over signature, the
vault, the multisig config, the threshold, the number of members. Then the copy may say "upgrade authority: a
Squads multisig (threshold m of n)" — and must still say that this multisig can upgrade the program.

## 4b. After the hand-over: point the services at the deployment

- Yield service: `SOLANA_RPC_URL=<rpc>` (it samples Kamino's market and serves `/v1/solana/borrow`).
- Keeper: `OILSKIN_SOLANA_PROGRAM_ID=<program id>`, `SOLANA_RPC_URL`, `SOLANA_STORE_PATH` (absolute; a store
  belongs to one cluster and one program). Observe-only, until a keeper key exists, also needs
  `SOLANA_SIM_PAYER` (a funded public key the read-only simulations name as fee payer). With a key,
  `KEEPER_SOLANA_KEYPAIR` replaces it and `KEEPER_MAX_SALE_USDC` stays 0 (never sells) until the founder sets it.
  `keeper_protect` names the keeper's own USDC and ZEC token accounts on every call, a repay-only one too; the
  agent creates either one, in its own transaction, the first time it is missing (RT-20261124-19), so the keeper
  key needs a little SOL for that rent as well as its fees.
  `SOLANA_PRICE_SOURCE` defaults to `jupiter`, which runs on mainnet-beta only; a devnet run sets
  `SOLANA_EXPECTED_GENESIS_HASH`. `CCTP_LOOKUP_TABLE` is the table from §2b. `SOLANA_CROSSCHECK_RPC_URL` is a second,
  independently operated Solana RPC (a different host from `SOLANA_RPC_URL`, same cluster): without it the keeper never
  closes a Base LP and burns it home, and rungs 3–4 of a linked pair are answered on Solana (RT-20261126-6). Which
  provider is the founder's choice. The full list is
  `agent/src/solana/config.ts`; `solana/SETUP.md` has the worked example. The keeper's public key goes to the
  web as `NEXT_PUBLIC_OILSKIN_SOLANA_KEEPER`.
- Web: `NEXT_PUBLIC_SOLANA_CLUSTER=mainnet-beta` (the only deployed value it accepts; `localnet` is the
  harness), `NEXT_PUBLIC_OILSKIN_SOLANA_PROGRAM=<program id>`, `NEXT_PUBLIC_SOLANA_RPC_URL=<rpc>`, and
  `NEXT_PUBLIC_CROSS_CHAIN_LOOP` left unset until the first mainnet crossing (D35) has passed; the web's encoders are pinned to `solana/idl/oilskin.json` — after any IDL
  change run `node solana/scripts/sync-idl.mjs` then `node web/scripts/sync-solana-idl.mjs`, and both seams
  (`npm test -w @zyo/agent`, `npm test -w @zyo/web`) must be green before the deploy.

## 5. Upgrading later, through the multisig

Any funded key can write a buffer, so nothing about a buffer says where its bytes came from. Each step below ties
them to the reviewed commit before a member approves (RT-20261126-18).

1. **Build the reviewed commit reproducibly and record its hash.** At the reviewed (and, per decision 7, audited)
   commit: `cd solana && solana-verify build` (Ellipsis Labs' Docker-pinned build, so anyone gets the same bytes
   from the same commit), `node scripts/sync-idl.mjs --check`, then
   `node solana/scripts/upgrade-check.mjs --so target/deploy/oilskin.so` — that hash and the commit go in
   `DEPLOYMENTS.md` before any buffer exists. At least one member other than the builder repeats the build and
   must get the same hash.
2. Write the buffer with any funded key: `solana program write-buffer target/deploy/oilskin.so --url <rpc>`. That
   key pays the buffer's rent (several SOL for this program). Record its public address in `DEPLOYMENTS.md` as the
   upgrade's **spill account**: on execution the loader returns the buffer's whole balance there. (The vault is the
   other acceptable choice, if the members prefer the balance to come back to the multisig; record whichever is
   agreed before the proposal exists.)
3. **At once**, hand the buffer to the vault: `solana program set-buffer-authority <buffer> --new-buffer-authority
   <squads vault>`. Until this lands the writer can overwrite the bytes; after it, only the multisig can.
4. In Squads, propose a transaction with the BPF Upgradeable Loader **Upgrade** instruction (program, the buffer,
   spill account = the recorded one from step 2, authority = the vault) and nothing else. Note the proposal's transaction index (the Squads app
   shows it).
5. **Every member, after the proposal exists and before approving**, runs:

   ```bash
   node solana/scripts/upgrade-check.mjs --proposal <squads multisig> <transaction index> --program <program id> --hash <recorded hash> --expect <squads vault> --spill <recorded spill account> --buffer <announced buffer> --rpc <rpc>
   ```

   It reads the proposal itself — the Squads v4 VaultTransaction the multisig will execute — not only the buffer
   someone announced. Exit 0 (MATCH) only when that transaction holds exactly one instruction, a loader Upgrade
   of this program signed by the vault, with no address lookup table; the buffer the Upgrade names is the
   announced one, its spill account is the recorded one (a member who proposes could otherwise name their own
   address and be paid the buffer's balance), its authority is already the vault, and its bytes hash to the recorded build (the same value
   `solana-verify get-buffer-hash` prints); and the multisig is proven as in §4 with a time lock. Anything else is
   a refusal by name: do not approve. Checking the announced buffer alone is not enough: a member who writes two
   buffers, hands both to the vault and proposes can name the poisoned one in the Upgrade, and the loader would
   accept it, so the script refuses `--buffer` without `--proposal`.
6. Members approve to threshold; the time lock runs. **Just before executing**, run the same command again
   (exit 0 required), then execute.
7. `node solana/scripts/upgrade-check.mjs --program <program id> --hash <recorded hash> --rpc <rpc>` must say
   MATCH, and `node solana/scripts/authority.mjs --program <program id> --expect <squads vault> --multisig <squads
   multisig>` must still say DONE (the authority did not move) and show the new deploy slot.

What this page does not cover: making the program immutable (`--final`) — it would remove the ability to fix a
bug that traps users' positions, so it is not the plan; and the Squads member/threshold policy, which is the
founder's decision and lives in `DEPLOYMENTS.md` once made.
