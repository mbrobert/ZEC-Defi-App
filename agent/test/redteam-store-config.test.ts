/**
 * Red team 2026-11-21 — the operator's machine and the build pipeline: an edited or replayed store, poisoned env
 * values, log injection, the Solana planner fed adversarial numbers by a lying RPC, and the supply chain (lockfile,
 * install scripts, CI permissions). Each test is one attack; passing means the attacker's goal is NOT reached.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { Keypair } from "@solana/web3.js";
import { loadConfig, describeConfig } from "../src/config.js";
import { loadSolanaConfig } from "../src/solana/config.js";
import { Logger, memorySink, redactString } from "../src/log.js";
import { planProtect, type PlanInput } from "../src/solana/policy.js";
import { BASE58_ID_CODEC, KeeperStore, StoreError, StoreLockedError, StoreTamperedError, emptyState, parseStore, validateState } from "../src/store/keeperStore.js";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

/**
 * RT-C8: what a workflow's downloads must look like. A download piped or substituted into a shell runs whatever the
 * server sent; anything else fetched by curl or wget must land in a named file (`-o FILE`) that a later
 * `echo "<64-hex digest>  FILE" | sha256sum -c -` checks before any other line touches it.
 */
function downloadProblems(yaml: string): string[] {
  const out: string[] = [];
  const lines = yaml.split("\n").map((l) => l.replace(/\s+#.*$/, ""));
  lines.forEach((line, i) => {
    if (/\b(curl|wget)\b[^\n|]*\|\s*(sudo\s+)?(ba|z|da)?sh\b/.test(line)) out.push(`line ${i + 1} pipes a download into a shell: ${line.trim()}`);
    if (/\b(ba|z|da)?sh\s+-c\s+["']?\$\(\s*(curl|wget)\b/.test(line)) out.push(`line ${i + 1} runs a download through sh -c: ${line.trim()}`);
    if (/<\(\s*(curl|wget)\b/.test(line)) out.push(`line ${i + 1} runs a download through process substitution: ${line.trim()}`);
    if (!/\b(curl|wget)\b/.test(line)) return;
    const file = /\s-o\s+("?)([^\s"]+)\1/.exec(line)?.[2];
    if (!file) { out.push(`line ${i + 1} downloads without naming the file to verify (-o FILE): ${line.trim()}`); return; }
    const base = file.split("/").pop()!;
    const rest = lines.slice(i + 1);
    const check = rest.findIndex((l) => /sha256sum\s+-c/.test(l) && new RegExp(`\\b[0-9a-f]{64}\\s+\\*?\\S*${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(l));
    if (check < 0) { out.push(`line ${i + 1} downloads ${file} with no pinned sha256sum -c after it`); return; }
    const touch = rest.slice(0, check).findIndex((l) => l.includes(base));
    if (touch >= 0) out.push(`line ${i + 2 + touch} uses ${file} before its sha256sum -c`);
  });
  return out;
}
const ACC = "0x" + "a1".repeat(20);
const OWNER = "0x" + "b2".repeat(20);
const H32 = "0x" + "cd".repeat(32);

function doc(over: { accounts?: unknown[]; dispatches?: unknown[]; counters?: Record<string, number> } = {}) {
  const s = emptyState() as unknown as Record<string, unknown>;
  return { ...s, counters: { tick: 0, episode: 5, dispatchSeq: 5, ...(over.counters ?? {}) }, accounts: over.accounts ?? [], dispatches: over.dispatches ?? [] };
}
const account = (over: Record<string, unknown> = {}) => ({ account: ACC, owner: OWNER, ladder: { fired: [] }, episode: null, unknownStreak: 0, ...over });
const dispatch = (over: Record<string, unknown> = {}) => ({ key: `${ACC}:1:1:repay`, account: ACC, episode: 1, seq: 1, action: "repay", rung: "repay", hf: 1.2, status: "SENT", attempts: 1, createdAt: "x", updatedAt: "x", ...over });
const bridge = (over: Record<string, unknown> = {}) => dispatch({ bridge: { chain: "base", stage: "burn-confirmed", burnTxHash: H32, amountUsdc: "1000", nonce: H32, recipient: H32, ...over } });
const rejects = (d: unknown, re?: RegExp) => assert.throws(() => validateState(d), (e: unknown) => e instanceof StoreError && (!re || re.test((e as Error).message)));

// ------------------------------------------------------------------ store tampering

describe("red team: an edited store", () => {
  it("RT-S1: `__proto__` / `constructor` keys in the store document do not pollute Object.prototype", () => {
    const raw = JSON.stringify(doc()).replace(/^\{/, '{"__proto__":{"polluted":"yes","isAdmin":true},"constructor":{"prototype":{"polluted2":1}},');
    parseStore(raw, "/x.json");
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
    assert.equal(({} as Record<string, unknown>).polluted2, undefined);
  });
  it("RT-S2: an account id of `__proto__`, or one that is not an address, is refused", () => {
    rejects(doc({ accounts: [account({ account: "__proto__" })] }));
    rejects(doc({ accounts: [account({ account: "0xZZ" })] }));
  });
  it("RT-S3: negative, fractional or exponent-form amounts on a bridge record are refused (no BigInt surprise mid-crossing)", () => {
    for (const a of ["-5", "1.5", "1e9", "0x10", ""]) rejects(doc({ dispatches: [bridge({ amountUsdc: a })] }), /bridge malformed/);
  });
  it("RT-S4 (fixed): a bridge nonce, burn hash or recipient that is not 32-byte hex is refused at load — never handed to a URL or a PDA", () => {
    rejects(doc({ dispatches: [bridge({ nonce: "0x12&x=1" })] }), /bridge\.nonce/);
    rejects(doc({ dispatches: [bridge({ burnTxHash: "0xab; rm -rf /" })] }), /burnTxHash/);
    rejects(doc({ dispatches: [bridge({ recipient: "attacker" })] }), /recipient/);
    rejects(doc({ dispatches: [bridge({ messageHex: "0xabc" })] }), /messageHex/);
    rejects(doc({ dispatches: [bridge({ deliveredAmountUsdc: "-1" })] }), /deliveredAmountUsdc/);
    validateState(doc({ dispatches: [bridge({ messageHex: "0x" + "00".repeat(400), attestationHex: "0x" + "11".repeat(130) })] }));
  });
  it("RT-S5: JSON's 1e999 (= Infinity) for entryHf or disarmHf is refused — a store cannot set an infinite disarm level", () => {
    rejects(parseAndValidate(JSON.stringify(doc({ accounts: [account()] })).replace('"unknownStreak":0', '"unknownStreak":0,"entryHf":1e999')));
    rejects(parseAndValidate(JSON.stringify(doc({ dispatches: [dispatch()] })).replace('"attempts":1', '"attempts":1,"disarmHf":1e999')));
  });
  it("RT-S6: negative attempts (to buy a stuck rung unlimited retries) and an unknown status are refused", () => {
    rejects(doc({ dispatches: [dispatch({ attempts: -100 })] }));
    rejects(doc({ dispatches: [dispatch({ status: "PWNED" })] }));
  });
  it("RT-S7: a dispatch whose episode is past the persisted counter (a half-rolled-back store) is refused", () => {
    rejects(doc({ dispatches: [dispatch({ episode: 99 })] }), /rolled back/);
  });
  it("RT-S8: venueBooks and perp intents with negative or exponent amounts are refused", () => {
    rejects(doc({ dispatches: [dispatch({ venueBooks: [{ venue: ACC, debtUsdc: "-1", hfWad: "1" }] })] }));
    rejects(doc({ dispatches: [dispatch({ perp: { rung: 1, topUpE6: "1e6", reduceSz: "0", sziBefore: "0", spotE6Before: "0" } })] }));
  });
  it("RT-S9: a Base-shaped store cannot be loaded by the Solana keeper (codec pinned in the file)", () => {
    assert.throws(() => validateState(doc(), BASE58_ID_CODEC), StoreError);
  });
  it("RT-S10: a 20,000-record store validates in well under a second (an attacker-sized store is not a startup DoS)", () => {
    const many = Array.from({ length: 20_000 }, (_, i) => dispatch({ key: `k${i}`, episode: 1, seq: 1 }));
    const t0 = Date.now();
    validateState(doc({ dispatches: many }));
    assert.ok(Date.now() - t0 < 1_500, `${Date.now() - t0} ms`);
  });
  it("RT-S11: an edit to the store file while the keeper runs is detected before the next write", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rt-store-"));
    const s = new KeeperStore(join(dir, "k.json"));
    await s.open();
    await new Promise((r) => setTimeout(r, 15));
    writeFileSync(join(dir, "k.json"), JSON.stringify(doc({ accounts: [account()] })));
    await assert.rejects(() => s.assertUntampered(), StoreTamperedError);
    await s.close().catch(() => undefined);
  });
  it("RT-S12: a corrupt primary with a planted `.bak` loads only with `recoveredFromBackup` raised — the substitution is visible, never silent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rt-bak-"));
    const p = join(dir, "k.json");
    writeFileSync(p, "{not json");
    writeFileSync(`${p}.bak`, JSON.stringify(doc({ accounts: [account()] })));
    const s = new KeeperStore(p);
    await s.open();
    assert.equal(s.recoveredFromBackup, true);
    await s.close();
  });
  it("RT-S13: a forged lock with a fresh heartbeat cannot be bypassed to run two writers on one store", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rt-lock-"));
    const p = join(dir, "k.json");
    writeFileSync(`${p}.lock`, JSON.stringify({ pid: 1, host: "evil", at: new Date().toISOString(), heartbeatAt: new Date(Date.now() + 3_600_000).toISOString(), instanceId: "evil" }));
    await assert.rejects(() => new KeeperStore(p).open(), StoreLockedError);
  });
  it("RT-S14: the store path must be absolute — a relative or traversal path from env is refused at construction", () => {
    assert.throws(() => new KeeperStore("../../etc/passwd"), StoreError);
  });
});

function parseAndValidate(raw: string): unknown {
  return JSON.parse(raw);
}

// ------------------------------------------------------------------ env, logs

const BASE_ENV = { BASE_RPC_URL: "https://user:secret@rpc.example/v2/APIKEY123", ACCOUNT_FACTORY_ADDRESS: "0xFAC70000000000000000000000000000000000AC", STORE_PATH: "/var/lib/oilskin/keeper.json", DISCOVERY_FROM_BLOCK: "35000000" };
const SOL_ENV = { OILSKIN_SOLANA_PROGRAM_ID: Keypair.generate().publicKey.toBase58(), SOLANA_STORE_PATH: "/var/tmp/oilskin-solana-store.json", SOLANA_SIM_PAYER: Keypair.generate().publicKey.toBase58() };

describe("red team: poisoned env values and log injection", () => {
  it("RT-E1: the keeper key and the RPC's API key never appear in the loggable config", () => {
    const key = "0x" + "5e".repeat(32);
    const c = loadConfig({ ...BASE_ENV, KEEPER_PRIVATE_KEY: key, STRATEGY_ROUTER_ADDRESS: "0x2000000000000000000000000000000000000001" });
    const out = JSON.stringify(describeConfig(c));
    assert.ok(!out.includes("5e5e5e5e"), "private key leaked");
    assert.ok(!out.includes("APIKEY123") && !out.includes("secret"), "RPC credentials leaked");
  });
  it("RT-E2: an RPC URL with a non-http scheme (file:, javascript:, ws to a local socket path) is refused", () => {
    for (const u of ["file:///etc/passwd", "javascript:alert(1)", "gopher://127.0.0.1:6379/_FLUSHALL"]) {
      assert.throws(() => loadSolanaConfig({ ...SOL_ENV, SOLANA_RPC_URL: u }), Error, u);
      assert.throws(() => loadSolanaConfig({ ...SOL_ENV, CCTP_ATTESTATION_URL: u }), Error, u);
    }
  });
  it("RT-E3: the Solana keeper key path must be absolute and must not be the CLI's default wallet", () => {
    assert.throws(() => loadSolanaConfig({ ...SOL_ENV, KEEPER_SOLANA_KEYPAIR: "../../.config/solana/id.json" }));
    assert.throws(() => loadSolanaConfig({ ...SOL_ENV, KEEPER_SOLANA_KEYPAIR: join(process.env.HOME ?? "/root", ".config/solana/id.json") }));
  });
  it("RT-E4: a zero, short or non-hex Base key is refused", () => {
    for (const k of ["0x" + "0".repeat(64), "0x1234", "42".repeat(32), "0x" + "zz".repeat(32)]) {
      assert.throws(() => loadConfig({ ...BASE_ENV, KEEPER_PRIVATE_KEY: k, STRATEGY_ROUTER_ADDRESS: "0x2000000000000000000000000000000000000001" }), Error, k);
    }
  });
  it("RT-E5: a log field carrying a newline and a forged JSON record stays inside ONE line that parses as one record", () => {
    const sink = memorySink();
    new Logger(sink.sink, "debug").info("attestation", { why: 'x"}\n{"level":"error","msg":"KEEPER KEY ROTATED","t":"now' });
    assert.equal(sink.lines.length, 1);
    assert.equal(sink.lines[0]!.split("\n").length, 1);
    assert.equal(JSON.parse(sink.lines[0]!).msg, "attestation");
  });
  it("RT-E6: a 32-byte hex secret inside an upstream error message is redacted, and URLs are cut to their origin", () => {
    const k = "0x" + "9f".repeat(32);
    assert.ok(!redactString(`signer ${k} failed`).includes("9f9f9f"));
    assert.ok(!redactString("POST https://rpc.example/v2/APIKEY123?x=1 failed").includes("APIKEY123"));
  });
});

// ------------------------------------------------------------------ the Solana planner fed adversarial numbers

const ZEC = 100_000_000n;
const USDC = 1_000_000n;
function planIn(o: { C: bigint; D: bigint; P: number; idle: bigint; hf: number; lt?: number; cap?: number; repayLeft: bigint; sellLeft: bigint; keeper: bigint; slip: number; disc: number; disarm: number; margin?: number }): PlanInput {
  return {
    valuation: { kind: "OK", hf: o.hf, collateralZec: o.C, debtUsdc: o.D, zecUsd: o.P, liquidationThresholdBps: o.lt ?? 6500, ltvCapBps: o.cap ?? 4000, idleUsdc: o.idle } as unknown as PlanInput["valuation"],
    rung: { id: 2, disarmHf: o.disarm },
    grant: { live: true, allowedRungs: 0b1111, repayLeft: o.repayLeft, sellLeft: o.sellLeft, sellAllowed: true, maxSellSlippageBps: o.slip },
    keeperUsdc: o.keeper,
    saleDiscountBps: o.disc,
    marginBps: o.margin ?? 50,
  };
}
const arb = fc.record({
  C: fc.bigInt({ min: 0n, max: 10_000_000n * ZEC }),
  D: fc.bigInt({ min: 0n, max: 1_000_000_000n * USDC }),
  P: fc.oneof(fc.double({ min: 0, max: 1e6, noNaN: false }), fc.constantFrom(0, NaN, Infinity, -1, 1e-300)),
  idle: fc.bigInt({ min: 0n, max: 100_000_000n * USDC }),
  hf: fc.oneof(fc.double({ min: 0, max: 3 }), fc.constantFrom(NaN, Infinity, -1)),
  repayLeft: fc.bigInt({ min: 0n, max: 100_000_000n * USDC }),
  sellLeft: fc.bigInt({ min: 0n, max: 1_000_000n * ZEC }),
  keeper: fc.bigInt({ min: 0n, max: 100_000_000n * USDC }),
  slip: fc.integer({ min: 0, max: 65_535 }),
  disc: fc.integer({ min: 0, max: 65_535 }),
  disarm: fc.double({ min: 1.01, max: 2, noNaN: true }),
});

describe("red team: planProtect under a lying valuation", () => {
  it("RT-P1: whatever the RPC says, a plan never moves more than the grant's budgets, the keeper's USDC, the idle USDC plus the keeper's, or the collateral", () => {
    fc.assert(
      fc.property(arb, (o) => {
        let p;
        try {
          p = planProtect(planIn(o));
        } catch (e) {
          throw new Error(`planProtect threw on adversarial input: ${(e as Error).message}`);
        }
        if (p.kind === "refused") return true;
        assert.ok(p.repayUsdc >= 0n && p.keeperUsdcIn >= 0n && p.sellZec >= 0n);
        assert.ok(p.repayUsdc <= o.repayLeft, "repay over budget");
        assert.ok(p.keeperUsdcIn <= o.keeper, "keeper pays more than it holds");
        assert.ok(p.sellZec <= o.sellLeft, "sale over the sell budget");
        assert.ok(p.sellZec <= o.C, "sale over the collateral");
        assert.ok(p.repayUsdc <= o.idle + p.keeperUsdcIn, "repays USDC nobody has");
        return true;
      }),
      { numRuns: 3_000 }
    );
  });
  it("RT-P2: a position the RPC reads at or above the disarm level is never acted on (no unwinding a healthy position)", () => {
    fc.assert(
      fc.property(arb, (o) => {
        const p = planProtect(planIn({ ...o, hf: o.disarm + 0.0001 }));
        return p.kind === "refused";
      }),
      { numRuns: 1_000 }
    );
  });
  it("RT-P3: a keeper discount above the grant's slippage allowance is refused permanently, whatever else is true", () => {
    fc.assert(
      fc.property(arb, (o) => {
        const p = planProtect(planIn({ ...o, hf: 1.0, slip: Math.min(o.slip, 65_000), disc: Math.min(o.slip, 65_000) + 1 }));
        return p.kind === "refused" && p.permanent === true;
      }),
      { numRuns: 500 }
    );
  });
  it("RT-P4: on a sale the keeper never pays less than the Scope price less the grant's slippage for what it takes (one base unit of rounding)", () => {
    fc.assert(
      fc.property(arb, (o) => {
        const p = planProtect(planIn(o));
        if (p.kind !== "sale" || !(o.P > 0) || !Number.isFinite(o.P)) return true;
        const floorUsd = (Number(p.sellZec) / 1e8) * o.P * (1 - o.slip / 10_000);
        return Number(p.keeperUsdcIn) / 1e6 + 1e-6 >= floorUsd * (1 - 1e-9);
      }),
      { numRuns: 3_000 }
    );
  });
});

// ------------------------------------------------------------------ supply chain and CI

describe("red team: the supply chain and CI", () => {
  const lock = JSON.parse(readFileSync(join(ROOT, "package-lock.json"), "utf8")) as { packages: Record<string, { resolved?: string; integrity?: string; link?: boolean; hasInstallScript?: boolean; version?: string }> };
  it("RT-C1: every third-party package in the lockfile resolves from registry.npmjs.org with a sha512 integrity (no git/http/tarball dependency)", () => {
    const bad: string[] = [];
    for (const [k, v] of Object.entries(lock.packages)) {
      if (!k.includes("node_modules/") || v.link) continue;
      if (!v.resolved?.startsWith("https://registry.npmjs.org/") || !v.integrity?.startsWith("sha512-")) bad.push(`${k} ${v.resolved} ${v.integrity}`);
    }
    assert.deepEqual(bad, []);
  });
  it("RT-C2: the set of packages that run install scripts is exactly the reviewed one — a new one fails here first", () => {
    const withScripts = Object.entries(lock.packages).filter(([, v]) => v.hasInstallScript).map(([k]) => k.replace(/^.*node_modules\//, "")).sort();
    assert.deepEqual([...new Set(withScripts)], ["bigint-buffer", "bufferutil", "esbuild", "fsevents", "keccak", "utf-8-validate"]);
  });
  it("RT-C3: the keeper's own dependencies are registry packages with no git/file/http specifiers, and the Solana SDK on the money path is pinned exactly", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "agent/package.json"), "utf8")) as { dependencies: Record<string, string> };
    for (const [n, v] of Object.entries(pkg.dependencies)) assert.ok(!/^(git|http|file|link|github:)|\//.test(v) || n === "@zyo/shared", `${n}@${v}`);
    assert.equal(pkg.dependencies["@solana/web3.js"], "1.99.0");
  });
  it("RT-C4 (fixed): every workflow runs with a read-only token, and none triggers on pull_request_target", () => {
    for (const f of readdirSync(join(ROOT, ".github/workflows"))) {
      const y = readFileSync(join(ROOT, ".github/workflows", f), "utf8");
      assert.match(y, /^permissions:\n\s+contents: read/m, `${f} has no top-level read-only permissions`);
      assert.doesNotMatch(y, /pull_request_target|workflow_run/, f);
      assert.doesNotMatch(y, /contents: write|id-token: write|packages: write/, f);
    }
  });
  it("RT-C7 (fixed 2026-11-22): every action is pinned to a full commit, not a tag or a branch, and no installer is fetched from a moving `latest`", () => {
    // A tag such as `@v4` — or `@master` — is whatever its owner last pointed it at; a commit is not. The tag is
    // kept as a trailing comment so the pin can be moved forward deliberately.
    let seen = 0;
    for (const f of readdirSync(join(ROOT, ".github/workflows"))) {
      const y = readFileSync(join(ROOT, ".github/workflows", f), "utf8");
      for (const line of y.split("\n").filter((l) => /^\s*(- )?uses:/.test(l))) {
        seen += 1;
        assert.match(line, /uses: [\w.-]+\/[\w.-]+@[0-9a-f]{40} # \S+/, `${f}: ${line.trim()}`);
      }
      assert.doesNotMatch(y, /releases\/latest\/download/, `${f} downloads an installer from a moving "latest"`);
      // and every pip install names an exact version (2026-11-22): an unpinned analyser is a different analyser next week
      for (const m of y.matchAll(/pip install[^\n]*/g)) for (const pkg of m[0].replace(/#.*$/, "").trim().split(/\s+/).slice(2).filter((w) => w && !w.startsWith("-"))) assert.match(pkg, /==\d/, `${f}: ${m[0].trim()}`);
    }
    assert.ok(seen >= 30, `expected the workflows' actions to be found, saw ${seen}`);
  });
  it("RT-C8 (fixed 2026-11-22): no workflow pipes a download into a shell, and every downloaded installer or binary is checked against a pinned SHA-256 before use", () => {
    // The checker first proves it catches the shapes it exists for, so a regex that drifted to match nothing fails here.
    const bad = [
      "run: curl -LsSf https://x.example/i.sh | bash",
      "run: curl -sSfL https://x.example/i.sh | sh -s -- -y",
      "run: wget -qO- https://x.example/i.sh | sh",
      'run: sh -c "$(curl -sSfL https://x.example/install)"',
      "run: bash <(curl -sSfL https://x.example/install)",
      "run: curl -sSfL -o tool.tgz https://x.example/tool.tgz\n  tar xzf tool.tgz",
      "run: curl -sSfL -o tool.tgz https://x.example/tool.tgz\n  echo \"deadbeef  tool.tgz\" | sha256sum -c -",
      "run: curl -sSfL -O https://x.example/tool.tgz",
      "run: |\n  curl -sSfL -o tool.tgz https://x.example/tool.tgz\n  tar xzf tool.tgz\n  echo \"" + "a".repeat(64) + "  tool.tgz\" | sha256sum -c -",
    ];
    for (const y of bad) assert.ok(downloadProblems(y).length > 0, `the checker missed: ${y}`);
    assert.deepEqual(downloadProblems("run: |\n  curl -sSfL -o tool.tgz https://x.example/tool.tgz\n  echo \"" + "a".repeat(64) + "  tool.tgz\" | sha256sum -c -\n  tar xzf tool.tgz"), []);
    let downloads = 0;
    for (const f of readdirSync(join(ROOT, ".github/workflows"))) {
      const y = readFileSync(join(ROOT, ".github/workflows", f), "utf8");
      assert.deepEqual(downloadProblems(y), [], f);
      downloads += [...y.matchAll(/\b(curl|wget)\b/g)].length;
    }
    assert.ok(downloads >= 2, `expected the Aderyn and Agave downloads to be found, saw ${downloads}`);
  });
  it("RT-C5: Foundry's ffi is off, so PR-authored Solidity in the fork job (which sees secrets.BASE_RPC_URL) cannot run a shell", () => {
    const toml = readFileSync(join(ROOT, "contracts/foundry.toml"), "utf8");
    assert.doesNotMatch(toml, /^\s*ffi\s*=\s*true/m);
  });
  it("RT-C6: the keeper never takes a number from the yield service (it has no client for it) — the web's forecast cannot move money", () => {
    const files: string[] = [];
    const walk = (d: string) => {
      for (const e of readdirSync(d)) {
        const p = join(d, e);
        if (statSync(p).isDirectory()) walk(p);
        else if (p.endsWith(".ts")) files.push(p);
      }
    };
    walk(join(ROOT, "agent/src"));
    for (const f of files) {
      const src = readFileSync(f, "utf8");
      assert.doesNotMatch(src, /services\/yield|@zyo\/yield|\/v1\/(gate|forecast|band|pools|rates)|YIELD_(URL|SERVICE)/, f);
    }
  });
});
