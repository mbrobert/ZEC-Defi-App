/**
 * The Solana keeper's configuration — the cross-chain knobs added 2026-09-25 (the Fast-versus-Standard
 * policy the Base burner applies), validated by name like every other variable, with the shared defaults
 * when unset, and never a secret in the loggable description.
 */
import { describe, it } from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { memorySink } from "../src/log.js";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import { CCTP_FINALITY_POLICY_DEFAULTS, SOLANA_CLUSTER } from "@zyo/shared";
import { ConfigError } from "../src/config.js";
import { clusterRefusal, describeSolanaConfig, loadSolanaConfig } from "../src/solana/config.js";

const BASE_ENV = {
  OILSKIN_SOLANA_PROGRAM_ID: Keypair.generate().publicKey.toBase58(),
  SOLANA_STORE_PATH: "/var/tmp/oilskin-solana-store.json",
  SOLANA_SIM_PAYER: Keypair.generate().publicKey.toBase58(),
};

describe("the Solana keeper config — the CCTP finality policy", () => {
  it("defaults to the shared policy when nothing is set, and the description carries it", () => {
    const c = loadSolanaConfig({ ...BASE_ENV });
    assert.deepEqual(c.cctpFinality, CCTP_FINALITY_POLICY_DEFAULTS);
    assert.deepEqual(describeSolanaConfig(c).cctpFinality, CCTP_FINALITY_POLICY_DEFAULTS);
  });

  it("each knob is read by name", () => {
    const c = loadSolanaConfig({ ...BASE_ENV, CCTP_MAX_FAST_FEE_BPS: "25", CCTP_FEE_HEADROOM_PCT: "100", CCTP_ALLOWANCE_HEADROOM_PCT: "25", CCTP_ALLOWANCE_MAX_AGE_S: "120" });
    assert.deepEqual(c.cctpFinality, { maxFastFeeBps: 25, feeHeadroomPct: 100, allowanceHeadroomPct: 25, allowanceMaxAgeS: 120 });
  });

  it("a bad value is refused by the variable's name: a fractional ceiling, a ceiling of a whole amount, negative headroom, an allowance headroom of 100 %, a zero age", () => {
    const bad = (over: Record<string, string>, re: RegExp) => assert.throws(() => loadSolanaConfig({ ...BASE_ENV, ...over }), (e: unknown) => e instanceof ConfigError && re.test(e.message));
    bad({ CCTP_MAX_FAST_FEE_BPS: "1.5" }, /CCTP_MAX_FAST_FEE_BPS.*integer/);
    bad({ CCTP_MAX_FAST_FEE_BPS: "10000" }, /CCTP_MAX_FAST_FEE_BPS.*≤ 9999/);
    bad({ CCTP_FEE_HEADROOM_PCT: "-1" }, /CCTP_FEE_HEADROOM_PCT.*≥ 0/);
    bad({ CCTP_ALLOWANCE_HEADROOM_PCT: "100" }, /CCTP_ALLOWANCE_HEADROOM_PCT.*≤ 99/);
    bad({ CCTP_ALLOWANCE_MAX_AGE_S: "0" }, /CCTP_ALLOWANCE_MAX_AGE_S.*≥ 1/);
    bad({ CCTP_ALLOWANCE_MAX_AGE_S: "abc" }, /CCTP_ALLOWANCE_MAX_AGE_S.*number/);
  });
});

describe("the Solana keeper pins the cluster it runs on (AUDIT-2026-11-22 hardening: no genesis-hash pin)", () => {
  const MAINNET = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
  const DEVNET = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
  const LOCAL = Keypair.generate().publicKey.toBase58(); // a localnet's hash is new with every ledger

  it("the pinned hash is mainnet-beta's, and it is what the description names by default", () => {
    assert.equal(SOLANA_CLUSTER.genesisHash, MAINNET);
    const c = loadSolanaConfig({ ...BASE_ENV });
    assert.equal(c.priceSource, "jupiter");
    assert.equal(c.expectedGenesisHash, undefined);
    assert.equal(describeSolanaConfig(c).expectedGenesisHash, MAINNET);
  });

  it("a mainnet configuration runs on mainnet-beta and nowhere else — a devnet, a fork or a lying RPC is refused by name", () => {
    const c = loadSolanaConfig({ ...BASE_ENV });
    assert.equal(clusterRefusal(MAINNET, c), null);
    assert.match(clusterRefusal(DEVNET, c)!, /genesis hash is EtWTRABZ.*not mainnet-beta's 5eykt4Us.*refusing to run a mainnet configuration on another cluster/);
    assert.match(clusterRefusal(LOCAL, c)!, /refusing to run a mainnet configuration/);
  });

  it("scope-only (no independent price) never runs on mainnet-beta, even when the operator names mainnet's hash", () => {
    const c = loadSolanaConfig({ ...BASE_ENV, SOLANA_PRICE_SOURCE: "scope-only" });
    assert.equal(clusterRefusal(LOCAL, c), null, "a localnet, unpinned");
    assert.match(clusterRefusal(MAINNET, c)!, /"scope-only" \(no independent price — localnet only\) and the RPC is mainnet-beta: refusing to run/);
    const forced = loadSolanaConfig({ ...BASE_ENV, SOLANA_PRICE_SOURCE: "scope-only", SOLANA_EXPECTED_GENESIS_HASH: MAINNET });
    assert.match(clusterRefusal(MAINNET, forced)!, /refusing to run/);
  });

  it("a cluster the operator named must be the one answered: devnet on purpose runs on devnet only", () => {
    const c = loadSolanaConfig({ ...BASE_ENV, SOLANA_EXPECTED_GENESIS_HASH: DEVNET });
    assert.equal(c.expectedGenesisHash, DEVNET);
    assert.equal(clusterRefusal(DEVNET, c), null);
    assert.match(clusterRefusal(MAINNET, c)!, /not the SOLANA_EXPECTED_GENESIS_HASH EtWTRABZ/);
    assert.match(clusterRefusal(LOCAL, c)!, /not the cluster the keeper was configured for/);
    assert.throws(() => loadSolanaConfig({ ...BASE_ENV, SOLANA_EXPECTED_GENESIS_HASH: "not-base58!" }), (e: unknown) => e instanceof ConfigError && /SOLANA_EXPECTED_GENESIS_HASH/.test(String(e)));
  });
});

describe("the Solana keeper's notifications are at parity with the Base keeper's, and it holds one key (2026-11-23)", () => {
  it("NOTIFY_WEBHOOK_URL is validated, its token is read, and the description says only whether one is set", () => {
    assert.throws(() => loadSolanaConfig({ ...BASE_ENV, NOTIFY_WEBHOOK_URL: "not a url" }), (e: unknown) => e instanceof ConfigError && /NOTIFY_WEBHOOK_URL/.test(String(e)));
    assert.throws(() => loadSolanaConfig({ ...BASE_ENV, NOTIFY_WEBHOOK_URL: "ftp://hooks.example/k" }), /must be http\(s\)/);
    const c = loadSolanaConfig({ ...BASE_ENV, NOTIFY_WEBHOOK_URL: "https://hooks.example/keeper", NOTIFY_WEBHOOK_TOKEN: "tok-123" });
    assert.equal(c.notifyWebhookToken, "tok-123");
    assert.deepEqual(describeSolanaConfig(c).notify, { webhook: "set", token: "set" });
    assert.ok(!JSON.stringify(describeSolanaConfig(c)).includes("tok-123"), "the token never reaches the log");
  });

  it("NOTIFY_ALLOW_LOG_ONLY is 0 or 1, off by default", () => {
    assert.equal(loadSolanaConfig({ ...BASE_ENV }).notifyAllowLogOnly, false);
    assert.equal(loadSolanaConfig({ ...BASE_ENV, NOTIFY_ALLOW_LOG_ONLY: "1" }).notifyAllowLogOnly, true);
    assert.throws(() => loadSolanaConfig({ ...BASE_ENV, NOTIFY_ALLOW_LOG_ONLY: "yes" }), /NOTIFY_ALLOW_LOG_ONLY/);
  });

  it("a Base keeper key in the Solana keeper's environment is refused unless both-in-one-process was decided by name", () => {
    const withBase = { ...BASE_ENV, KEEPER_PRIVATE_KEY: "present" };
    assert.throws(() => loadSolanaConfig(withBase), (e: unknown) => e instanceof ConfigError && /one keeper key per process/.test(String(e)));
    assert.doesNotThrow(() => loadSolanaConfig({ ...withBase, KEEPER_ALLOW_BOTH_KEYS: "1" }));
  });
});

describe("the Solana keeper refuses to start with no person-facing channel (2026-11-23)", () => {
  const runEnv = (extra: Record<string, string> = {}) => ({
    ...BASE_ENV,
    SOLANA_PRICE_SOURCE: "scope-only",
    SOLANA_STORE_PATH: join(mkdtempSync(join(tmpdir(), "sol-notify-")), "k.json"),
    ...extra,
  });
  // a cluster that is not mainnet (scope-only is localnet-only) and a program that exists
  const connection = { getGenesisHash: async () => Keypair.generate().publicKey.toBase58(), getAccountInfo: async () => ({ executable: true, owner: Keypair.generate().publicKey, lamports: 1, data: Buffer.alloc(0) }) };

  it("no webhook and no NOTIFY_ALLOW_LOG_ONLY → a ConfigError naming NOTIFY_WEBHOOK_URL, before any tick", async () => {
    const { runSolanaKeeper } = await import("../src/solana/keeper.js");
    await assert.rejects(
      () => runSolanaKeeper(runEnv(), { maxTicks: 1, independent: null, sink: memorySink().sink, makeConnection: () => connection as never }),
      (e: unknown) => e instanceof ConfigError && /no person-facing notification channel/.test(String(e)),
    );
  });
});

describe("the Solana keeper config — the second Solana source (RT-20261126-6, Next up 43)", () => {
  it("absent by default, and the description says no Base burn is sent; set, only its host is described", () => {
    const none = loadSolanaConfig({ ...BASE_ENV });
    assert.equal(none.crossCheckRpcUrl, undefined);
    assert.match(String(describeSolanaConfig(none).crossCheckRpc), /no Base burn is sent/);
    const c = loadSolanaConfig({ ...BASE_ENV, SOLANA_RPC_URL: "https://rpc-a.example/k=1", SOLANA_CROSSCHECK_RPC_URL: "https://rpc-b.example/secret-path" });
    assert.equal(c.crossCheckRpcUrl, "https://rpc-b.example/secret-path");
    assert.equal(describeSolanaConfig(c).crossCheckRpc, "rpc-b.example", "a path may carry a provider key: never logged");
  });

  it("refused by name: not a URL, not http(s), or the same host as SOLANA_RPC_URL", () => {
    const bad = (over: Record<string, string>, re: RegExp) => assert.throws(() => loadSolanaConfig({ ...BASE_ENV, ...over }), (e: unknown) => e instanceof ConfigError && re.test(e.message));
    bad({ SOLANA_CROSSCHECK_RPC_URL: "not a url" }, /SOLANA_CROSSCHECK_RPC_URL.*valid URL/);
    bad({ SOLANA_CROSSCHECK_RPC_URL: "ws://rpc-b.example" }, /SOLANA_CROSSCHECK_RPC_URL.*http/);
    bad({ SOLANA_RPC_URL: "https://rpc-a.example/one", SOLANA_CROSSCHECK_RPC_URL: "https://RPC-A.example/two" }, /SOLANA_CROSSCHECK_RPC_URL.*independently operated/);
  });
});
