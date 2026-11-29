# CLAUDE.md — Oilskin (ZEC-Defi-App)

Read this before doing anything. These are the founder's standing rules; they
override convenience every time.

**Then read `docs/MASTER-PLAN.md`** (approved by the founder 2026-11-22;
decisions D14–D19). ZEC is the product; cbBTC and WETH are a side door.
Before starting any task, apply its §2 test — which ZEC-holder action does
this make possible? If none, it goes to `docs/BACKLOG.md`. Work goes one
stage at a time in its §5 order. The module descriptions below are still
accurate about what is built; where they disagree with the master plan about
priority, order, cbZEC (D18) or the liquidity pool (D19), the master plan wins.

## What this is

Oilskin: a chain-agnostic, ZEC-holder-centric DeFi app (founder's direction,
2026-09-11/12: wherever a market for ZEC exists, a ZEC holder can deploy it
there through Oilskin). The plan of record is `docs/MASTER-PLAN.md`; the
September decisions D1–D13 are in `docs/BUILD-PLAN-2026-09-12.md`. ZEC leads; the
four launch capabilities (borrow, earn, the cross-chain loop, long/short — D15) live in
the parts below, each built in full — never a "lite" notify-only variant — and launched
together:

- **Solana module** (program and keeper path built 2026-09-12, proven on
  localnet, not deployed): bridged ZEC (NEAR Intents / OmniBridge) as
  collateral on Kamino's ZCASH market, USDC borrowed, the same ladder run by
  an Anchor program + PDA (program-derived address) the user's wallet owns,
  protected by the keeper's Solana path (`agent/src/solana/`). Facts in
  `docs/VERIFIED-SOLANA-FACTS.md`; design and what the localnet runs proved in
  `docs/SOLANA-ARCHITECTURE.md`. A PDA-owned Kamino obligation cannot be
  handed to the wallet (klend refuses it); the exit is always through the
  program.
- **Base module** (built in this repo; its ZEC lane is not switched on yet):
  ZEC on Base is cbZEC (Coinbase's wrapped ZEC), deposited into the user's OWN
  smart account (`OilskinAccount`, EIP-1167 clone, owner = their wallet), with
  USDC borrowed on the existing Morpho Blue market that already lends against
  it (D18, which replaces D3; **Oilskin creates no market of its own**). That
  market's oracle is read (`docs/VERIFIED-BASE-FACTS.md` Addendum 20: it prices
  ZEC, not cbZEC, and does not check staleness); `GuardedMorphoBlueVenue` is
  built and not wired. cbZEC stays registered-disabled in code until master
  plan stage 1 item 4 switches it on. cbBTC and WETH on Aave v3 (or Morpho
  Blue) are the side door (D14), built and tested. The LP (liquidity provision) leg built
  today targets Aerodrome Slipstream (through the MaxFi/Snuggle engine, and directly
  via `SlipstreamLpVenue`), whose gauges stopped paying on 2026-10-22; the
  launch pool is USDC/cbZEC on Aero, integrated directly (D19, not built). A
  keeper (`agent/`) protects health inside a signed, scoped grant.
- **Cross-chain loop** (v1, Simple and Advanced — D6): USDC borrowed on Kamino
  crosses to the user's own Base account by Circle's CCTP V2 (Cross-Chain
  Transfer Protocol; mintRecipient = the user's `OilskinAccount`) and goes
  into the Base LP leg (today the Aerodrome code; at launch the USDC/cbZEC
  pool on Aero, D19 and master plan stage 3); a Solana-side USDC reserve keeps the repay rung atomic on
  Solana. The Base half is built (2026-09-13, A5.1: `StrategyRouter.openLpOnly`,
  `setSolanaRecipient`, `closeLpAndBurn`; design `SOLANA-ARCHITECTURE.md` §14);
  the Solana burn and reserve are built too (2026-09-13, B3.1: `set_base_account`,
  `deposit_for_burn`, the entry-HF record and the per-position ladder on chain);
  the keeper's cross-chain class (A5.2) and Stream C's glue (Circle's attestation,
  the Solana delivery, the resumable stage machine, the runbook) are built too
  (2026-09-13). What is left is the founder's: a process holding a Base key beside
  the Solana one, the address lookup table both cross-chain transactions need, and
  the first crossing — a few dollars on mainnet-beta ↔ Base after the audit, with no
  devnet variant built (MASTER-PLAN D35). Nothing has crossed a chain for real yet.
- **Long/short** (launch scope, D15): one ZEC perpetual position on Hyperliquid,
  owned by the user's account and watched by the keeper. The account and the
  keeper path are built (`agent/src/perps/`); the wizard, the testnet crossing
  and the audit pass are not (`docs/PERPS-DESIGN-2026-09-25.md` §12).

The yield model is a **forecast, not a gate** (D4, D5): every curated pool is
depositable in both modes after the user sees the forecast and acknowledges
it. Hard refusals are safety only: the registry entry floor, a borrow the
pool cannot fund, a stale oracle, a paused venue, a disabled asset, an
unfunded cross-chain reserve. Risk is the user's choice on a continuous
health-factor (HF) slider — HF ↔ borrow amount, both directions — above one
registry floor — **1.13 since 2026-11-28** (MASTER-PLAN Next up 89, "lower toward Aave"; 1.25 from
2026-09-12); the venue's own max LTV is the
only other ceiling (the 50 % product cap was removed the same day); "Sheltered"
1.55 and "Expert" 1.30 are quick-click marks, not modes; the ladder's rungs
derive from the entry HF the user chose (BUILD-PLAN §2b, D7), and the floor's
own ladder is 1.12 / 1.09 / 1.07 / 1.05 with 0.02 of hysteresis (each rung at least one
hysteresis above the next; every ladder from an entry of 1.19 up is as before). A3 and A4 have
landed; BUILD-PLAN §6 still lists the phrases that must not come back.

A loan stays on the chain it was borrowed on — the debt, the collateral and
the repayment never move; only the borrowed USDC may cross, by CCTP, to be
deployed on the other chain (D6). Shared across chains: the ladder, the slider
rules, the forecast math, the copy rules, the one website. Nothing is
deployed yet. Start with `docs/MASTER-PLAN.md`, then `docs/BUILD-PLAN-2026-09-12.md`
(D1–D13; D3 and the Morpho half of D12 are replaced by D18), then `README.md`
(prose only — it carries no counts and no dated readings), `docs/STATUS.md`
(generated by `npm run status`: every suite's count, what is deployed, the
forecast verdict, the audit history, the index of `docs/`), `SETUP.md`,
`docs/DIRECTION-2026-09-11.md`, `docs/CROSSCHAIN-LOOP-2026-09-12.md`,
`docs/VERIFIED-BASE-FACTS.md`, `docs/VERIFIED-SOLANA-FACTS.md`,
`docs/CROSSCHAIN-RUNBOOK-2026-09-13.md`,
`docs/AUDIT-2026-09-06.md`, `docs/TESTING.md`.

## Hard rules (never break these)

1. **Never construct, sign, or broadcast a transaction.** You may write and test
   code that does, and you may run read-only chain calls (`cast call`,
   `eth_call`, `eth_getLogs`). Deploys and any signed action are run by the
   founder himself, in his terminal, with his keys.
2. **Never read, request, print, or store a private key, seed phrase, keystore
   file, keystore password, or API secret.** `.env`, `.env.*`,
   `~/.foundry/keystores/`, and anything under `~/Documents/**/sensitive` are off
   limits (also enforced in `.claude/settings.json`). Public addresses and tx
   hashes are fine. If a task needs a secret, stop and tell the founder which
   variable to set and where; do not look for it.
3. **Never invent a number.** Every address, parameter, rate, LTV, heartbeat,
   or tick bound must be read from the chain or a primary source, dated, and
   recorded in `docs/VERIFIED-BASE-FACTS.md` before code depends on it. Probe
   every external contract on-chain (`cast code` non-empty, a real selector
   returns) before building on it — one "well-known" router address had no code.
4. **No financial or legal advice.** Model scenarios with the inputs stated;
   the founder decides.
5. **Push every green commit immediately.** GitHub `mbrobert/ZEC-Defi-App`
   `main` is the source of truth. A container recycle once lost 158 files of
   unpushed work; do not let that happen again. Commit → run the relevant
   suite → push. Never force-push `main`.
6. **When you remove or supersede something, grep for everything that still
   refers to it** (docs, copy, tests, prototypes) and strip it in the same
   commit. Replace, don't accumulate.
7. **Copy, don't move; deletions are the founder's job.** Never `rm` files the
   founder created; propose the deletion and let him do it.
8. **Spell out acronyms on first use** in any doc or user-facing copy
   (LTV = loan-to-value, HF = health factor, LP = liquidity provision, …).
9. **Honest copy.** Never claim "no operator custody", "guaranteed", "safe",
   "risk-free", or any word in `web/lib/copy.ts` `BANNED_WORDS`. A timelocked
   registry owner is still an owner; say so.
10. **Model policy** (`docs/ROADMAP.md` §6, added 2026-09-13 after a $100 day
    — cost, not whim; default changed by the founder 2026-11-23). **The
    project default is Opus 5.5 at medium effort** (`.claude/settings.json`
    `model` and `effortLevel`). Raise the effort (`/effort high`) for an
    adversarial audit pass, any change to money movement across a trust
    boundary (keeper rungs, the CCTP path, reserve accounting, grant budgets),
    a design document before code, or a bug that survived two attempts; drop
    back to medium once that piece is done. `/model sonnet` is fine for pure
    greps, doc edits and suite runs. **Fable is reserved, not default** — if
    you find yourself running on it, say so at the top of your reply; it
    should come off the same day it went on. **Ultracode** (multi-agent
    workflows) is opted into per turn by the founder; it multiplies tokens by
    its agent count, so do not start one unasked.

## How a session works (founder's decision, 2026-11-23)

**One builder at a time; the red-team reviewer is the one exception.** Parallel
builders were tried on 2026-11-23 and cost more than they saved: they collided on
shared files and landed money-path work unreviewed. Each task runs this loop:

1. **One task per session** (or `/clear` between tasks). `git pull` first, take
   the next MASTER-PLAN §5 item, apply its §2 test.
2. **Plan first on money paths** (guard, venue, keeper, grants, CCTP, deposit
   addresses): plan mode, naming the files and the test that proves it, read by
   the founder before code. Small fixes skip this.
3. **Test first** for any behaviour change: a test that fails on today's code.
4. **Small green commits**: the proving suite run and its count quoted,
   path-scoped `git add`, push (rule 5).
5. **Fresh-eyes review before pushing a money path**: `/code-review high` or a
   review subagent that sees only the diff. Fix, re-run, then push.
6. **Close**: MASTER-PLAN §8 rule 7's five lines, memory updated if something
   non-obvious was learned, `/clear`.

A task that hits a founder decision writes the question down and moves to the
next item rather than waiting.

**Two standing sessions, started by a phrase** (project skills in
`.claude/skills/`): **"get to building"** runs the `builder` skill — open
Critical/High red-team findings first, then the Next up queue in MASTER-PLAN §5,
claimed by a pushed commit before any code. **"get to reviewing"** runs the
`red-team` skill — a hostile reviewer that attacks everything landed since its
cursor, proves each attack with a local exploit test on a `redteam/*` branch, and
writes only `docs/AUDIT-*-redteam.md`, working in its own worktrees. They never
edit the same file, so both may run at once; start the red team at `/effort high`.
While the repository is public, exploit branches stay local and an open
Critical/High finding is published only as a stub (the `red-team` skill says how).
Any other session works in its own git worktree and announces the files it takes
before editing them.

## Working conventions

- Node ≥ 22, npm workspaces (`packages/shared`, `agent`, `services/yield`,
  `web`, `solana`). Build `packages/shared` first; every consumer imports its `dist/`.
- `solana/` is an Anchor workspace (Rust + Solana CLI + Anchor 1.2.0, installed
  by the founder per `solana/SETUP.md`); the ladder constants in
  `solana/programs/oilskin/src/generated/ladder.rs` are generated from
  `packages/shared` (`node solana/scripts/gen-ladder.mjs`) and pinned by
  `npm test -w @zyo/solana`. Never commit or read `target/deploy/*.json`,
  `~/.config/solana/`, or `solana/fixtures/*.json`.
- Foundry for `contracts/` (solc 0.8.24, via-IR, EVM cancun). Libraries are
  cloned into `contracts/lib/` and are NOT committed (see `SETUP.md`).
- Before claiming anything is done, run the suite that proves it and quote the
  count (`docs/TESTING.md` lists the expected counts). A suite that was green
  before your change must be green after it.
- Contract ABI (application binary interface) is generated, never hand-typed:
  `node scripts/verify-abi.mjs --write` → `contracts/abi/oilskin-abi.json` →
  `web/scripts/sync-abi.mjs`. If you touch a signature, regenerate both and run
  the agent's ABI seam (`npm test -w @zyo/agent`).
- Findings go in a dated `docs/AUDIT-*.md` with severity, file:line, the
  failing scenario, the fix commit, and the regression test path. Regression
  tests live in `contracts/test/audit-regressions/`.
- Keep the Simple / Advanced toggle. Every flow is written for someone who has
  never used DeFi: one decision per screen, plain words, the risk stated
  before the button.
- Prefer small commits with messages that say what changed and why. End commit
  messages with the Co-Authored-By trailer Claude Code adds by default.
- Do not run the keeper, yield service, or web app against mainnet with a
  signing key. Observe-only mode (no `KEEPER_PRIVATE_KEY`) is the only mode you
  run.
