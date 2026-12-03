#!/usr/bin/env node
// The builder's mechanical pre-run check for a test it did not write (RT-20261124-5; `.claude/skills/builder/SKILL.md`
// §3). Static, read-only: it never runs, imports or evaluates the file it checks. Exit 0 = nothing refused (the
// builder still reads every line), exit 1 = at least one REFUSE (do not run the test; tell the founder), exit 2 =
// usage or an unreadable file.
//
//   node scripts/check-imported-test.mjs <test file> [<test file> ...]
//
// Why: a JS/TS test runs with the builder's own rights in a checkout. A write to `.git/hooks/*`, `.git/config`
// (`core.fsmonitor`, `core.hooksPath`), `node_modules/*` or `.claude/*` dressed as fixture setup becomes code that
// the next git command, install or session runs on the founder's machine, which holds the deploy and keeper keys.
// So the rules are narrow and mechanical: what a test may legitimately need is listed, everything else refuses.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** Node modules that reach outside the process: processes, sockets, the network, code loading. */
const FORBIDDEN_MODULES = ["child_process", "worker_threads", "cluster", "net", "tls", "dgram", "dns", "http", "https", "http2", "inspector", "vm", "module", "repl", "v8"];
/** fs calls that change the disk. Allowed only on a path rooted in a directory the same file made with mkdtemp. */
const FS_WRITES = ["writeFile", "writeFileSync", "appendFile", "appendFileSync", "mkdir", "mkdirSync", "rm", "rmSync", "rmdir", "rmdirSync", "unlink", "unlinkSync", "rename", "renameSync", "copyFile", "copyFileSync", "cp", "cpSync", "symlink", "symlinkSync", "link", "linkSync", "chmod", "chmodSync", "chown", "chownSync", "truncate", "truncateSync", "utimes", "utimesSync", "createWriteStream", "opendir"];
/** process.env names a test may read or set: the web's build-time feature flags, and the localnet fixtures folder. */
const ENV_ALLOWED = /^(NEXT_PUBLIC_[A-Z0-9_]+|OILSKIN_FIXTURES)$/;
/** Paths no test has a reason to name. Matched inside string and template literals only. */
const FORBIDDEN_PATHS = [
  [/(^|[\/\\'"`\s])\.git([\/\\'"`\s]|$)/, ".git"],
  [/node_modules/, "node_modules"],
  [/(^|[\/\\])\.claude([\/\\]|$)/, ".claude"],
  [/(^|[\/\\])\.env(\.|[\/\\]|$)/, ".env"],
  [/(^|[\/\\])\.ssh([\/\\]|$)/, ".ssh"],
  [/(^|[\/\\])\.foundry([\/\\]|$)/, ".foundry"],
  [/\.config[\/\\]solana/, ".config/solana"],
  [/keystore/i, "keystore"],
  [/(^|[\/\\])target[\/\\]deploy([\/\\]|$)/, "target/deploy (program keypairs)"],
  [/^~[\/\\]|\$HOME|\/Users\/|\/home\//, "a home directory"],
];
/** Foundry cheatcodes that touch the disk, the environment, the network, keys or a signer. */
const SOL_FORBIDDEN = /\bvm\.(ffi|tryFfi|env\w*|setEnv|rpc\w*|readFile\w*|readLine|readDir|writeFile\w*|writeLine|writeJson|writeToml|removeFile|removeDir|createDir|copyFile|fsMetadata|exists|isFile|isDir|projectRoot|broadcast\w*|startBroadcast|stopBroadcast|rememberKey\w*|prompt\w*|createWallet|deriveKey|unixTime|sleep)\b/;

const lineOf = (src, index) => src.slice(0, index).split("\n").length;

/** String and template literal bodies with their offsets (a scan, not a parser: comments are skipped). */
function literals(src) {
  const out = [];
  const re = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`/g;
  for (let m; (m = re.exec(src)); ) {
    if (m[0].startsWith("//") || m[0].startsWith("/*")) continue;
    out.push({ text: m[0].slice(1, -1), index: m.index });
  }
  return out;
}

/** The source with comments blanked (newlines kept), so commented-out text is not judged as code. */
function stripComments(src) {
  return src.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " "));
}

export function checkSource(src, kind) {
  const findings = [];
  const refuse = (index, rule, snippet) => findings.push({ line: lineOf(src, index), rule, snippet: snippet.trim().slice(0, 120) });
  const code = stripComments(src);

  for (const l of literals(src)) {
    for (const [re, name] of FORBIDDEN_PATHS) if (re.test(l.text)) refuse(l.index, `names ${name}`, l.text);
  }

  if (kind === "sol") {
    for (const m of code.matchAll(new RegExp(SOL_FORBIDDEN, "g"))) refuse(m.index, `cheatcode vm.${m[1]}`, m[0]);
    for (const m of code.matchAll(/\bvm\.(createFork|createSelectFork|selectFork)\s*\(([^)]*)\)/g)) {
      if (!/^\s*"https:\/\/[^"]+"/.test(m[2])) refuse(m.index, `vm.${m[1]} without a literal https RPC`, m[0]);
    }
    for (const m of code.matchAll(/\bvm\.(sign|signP256|signCompact|signDelegation)\s*\(/g)) refuse(m.index, `vm.${m[1]}: check the key is an anvil default or makeAddrAndKey (founder review)`, m[0]);
    return findings;
  }

  // JS / TS.
  const mod = (s) => s.replace(/^node:/, "").split("/")[0];
  for (const m of code.matchAll(/\b(?:from\s*|import\s*\(\s*|require\s*\(\s*|import\s+)(['"`])([^'"`]+)\1/g)) {
    if (FORBIDDEN_MODULES.includes(mod(m[2]))) refuse(m.index, `imports ${m[2]}`, m[0]);
  }
  for (const m of code.matchAll(/\b(require|import)\s*\(\s*(?!(?:'[^'\n]*'|"[^"\n]*"|`[^`$]*`)\s*\))/g)) refuse(m.index, `${m[1]}() of a computed name`, m[0]);
  for (const m of code.matchAll(/\b(eval|createRequire|Function)\s*\(|\bnew\s+Function\s*\(|\bprocess\.(binding|dlopen|mainModule|_linkedBinding)\b|\bglobalThis\s*\[|\bmodule\.constructor\b/g)) {
    refuse(m.index, "dynamic code or loader access", m[0]);
  }
  for (const m of code.matchAll(/(?<![\w.$])(fetch|WebSocket|XMLHttpRequest|EventSource)\s*\(|\bnew\s+(WebSocket|XMLHttpRequest|EventSource)\b|\bglobalThis\.fetch\b/g)) {
    refuse(m.index, "network access", m[0]);
  }

  // process.env: only the allow-listed names, by literal name; never iterated, copied, deleted or indexed by a variable.
  for (const m of code.matchAll(/\bprocess\.env\b(\s*\.\s*([A-Za-z_$][\w$]*)|\s*\[\s*(['"`])([^'"`]+)\3\s*\])?/g)) {
    const name = m[2] ?? m[4];
    if (!name) refuse(m.index, "process.env used whole or by a computed name", m[0]);
    else if (!ENV_ALLOWED.test(name)) refuse(m.index, `process.env.${name} (only ${ENV_ALLOWED.source} may be read or set)`, m[0]);
  }

  // fs writes: only into a directory this file created with mkdtemp under the OS temp dir.
  const tempDirs = new Set();
  for (const m of code.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*=\s*(?:await\s+)?(?:[\w$]+\.)?mkdtemp(?:Sync)?\s*\(([^;\n]*)/g)) {
    if (/tmpdir\s*\(\s*\)/.test(m[2])) tempDirs.add(m[1]);
  }
  // A path built from a temp dir is a temp path: `const p = join(dir, "k.json")`, `= \`${dir}/x\``. Two passes cover a chain.
  for (let pass = 0; pass < 2; pass++) {
    for (const m of code.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*=\s*(?:(?:path\.)?(?:join|resolve)\s*\(\s*([A-Za-z_$][\w$]*)|`\$\{([A-Za-z_$][\w$]*)\})/g)) {
      if (tempDirs.has(m[2] ?? m[3])) tempDirs.add(m[1]);
    }
  }
  for (const m of code.matchAll(/(?<![\w$])mkdtemp(?:Sync)?\s*\(([^;\n]*)/g)) {
    if (!/tmpdir\s*\(\s*\)/.test(m[1])) refuse(m.index, "mkdtemp outside os.tmpdir()", m[0]);
  }
  const writeRe = new RegExp(`(?<![\\w$])(?:[\\w$]+\\.)?(${FS_WRITES.join("|")})\\s*\\(\\s*([^,)\\n]*)`, "g");
  for (const m of code.matchAll(writeRe)) {
    const target = m[2].trim();
    const root = target.match(/^(?:(?:path\.)?(?:join|resolve)\s*\(\s*)?\$?\{?([A-Za-z_$][\w$]*)/)?.[1] ?? target.match(/^`\$\{([A-Za-z_$][\w$]*)\}/)?.[1];
    if (!root || !tempDirs.has(root)) refuse(m.index, `fs ${m[1]} outside a mkdtemp directory`, m[0]);
  }
  return findings;
}

export function checkFile(path, readFile = readFileSync) {
  const kind = /\.sol$/.test(path) ? "sol" : /\.(m|c)?[jt]sx?$/.test(path) ? "js" : null;
  if (!kind) throw new Error(`${path}: not a .sol / .js / .ts test`);
  return checkSource(String(readFile(path)), kind);
}

export function main(argv, out = console.log, readFile = readFileSync) {
  if (!argv.length) {
    out("usage: node scripts/check-imported-test.mjs <test file> [...]");
    return 2;
  }
  let refused = 0;
  for (const p of argv) {
    let f;
    try {
      f = checkFile(p, readFile);
    } catch (e) {
      out(`ERROR ${e.message}`);
      return 2;
    }
    for (const x of f) out(`${p}:${x.line}: REFUSE ${x.rule}: ${x.snippet}`);
    if (f.length) refused++;
    else out(`${p}: nothing refused — now read every line before running it`);
  }
  return refused ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exit(main(process.argv.slice(2)));
