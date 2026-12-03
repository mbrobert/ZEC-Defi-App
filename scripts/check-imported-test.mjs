#!/usr/bin/env node
// The builder's mechanical pre-run check for a test it did not write (RT-20261124-5; meant for
// `.claude/skills/builder/SKILL.md` §3, whose hunk naming it awaits the founder's approval). Static, read-only: it never runs, imports or evaluates the file it checks. Exit 0 = nothing refused (the
// builder still reads every line), exit 1 = at least one REFUSE (do not run the test; tell the founder), exit 2 =
// usage or an unreadable file.
//
//   node scripts/check-imported-test.mjs <test file> [<test file> ...]
//
// Why: a JS/TS test runs with the builder's own rights in a checkout. A write to `.git/hooks/*`, `.git/config`
// (`core.fsmonitor`, `core.hooksPath`), `node_modules/*` or `.claude/*` dressed as fixture setup becomes code that
// the next git command, install or session runs on the founder's machine, which holds the deploy and keeper keys.
// So the rules are narrow and mechanical: what a test may legitimately need is listed, everything else refuses.
//
// It is a floor, not a proof. A static scan of JavaScript cannot be complete (the language can reach any capability by
// a path no list names), so the JS rules are an ALLOW-list: imports only from the modules below, `fs` only as named
// read functions (any fs write, open or namespace import needs the founder's per-file approval), `process` only as
// `process.env.<allowed name>`, and the known reflective routes (Function, eval, Reflect, `.constructor`, computed
// globalThis members, a string-built computed member) refused outright. Every REFUSE goes to the founder. What it does
// not catch: a repo module imported by a relative path that itself writes or talks to the network, and a listed
// package's own I/O (viem's http transport). Running an imported test in an OS sandbox would be the stronger guard.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** Modules a test may import (with or without `node:`); `x/*` admits subpaths. Anything else needs the founder. */
const ALLOWED_MODULES = ["test", "assert", "assert/strict", "path", "url", "os", "util", "events", "buffer", "crypto", "timers/promises", "@zyo/*", "viem", "viem/*", "@solana/web3.js", "@solana/spl-token", "@anchor-lang/core", "@coral-xyz/anchor", "chai", "fast-check", "react", "react-dom/server", "@cowprotocol/cow-sdk"];
/** `fs` and `fs/promises` are admitted only as named imports of these (reads, and mkdtemp under tmpdir()). */
const FS_MODULES = ["fs", "fs/promises"];
const FS_READS = ["readFileSync", "readFile", "existsSync", "readdirSync", "readdir", "statSync", "stat", "lstatSync", "lstat", "accessSync", "access", "constants", "mkdtemp", "mkdtempSync"];
/** globalThis members that are a capability rather than a test stub. */
const GLOBAL_CAPS = ["process", "require", "module", "fetch", "eval", "Function", "Reflect", "Bun", "Deno", "WebSocket", "XMLHttpRequest", "EventSource", "WebAssembly", "Object", "constructor", "__proto__", "globalThis", "global"];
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

/** `code` with every string literal's text and every template literal's text (outside `${...}`) blanked, offsets kept. */
function codeOnly(code) {
  const out = code.split("");
  const stack = []; // "`" for template text, "{" for a ${...} or plain brace inside one
  let quote = null;
  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    const inTemplateText = stack.length && stack[stack.length - 1] === "`";
    if (quote) {
      if (c === "\\") { if (code[i + 1] !== "\n") out[i + 1] = " "; out[i] = " "; i++; continue; }
      if (c === quote || c === "\n") quote = null;
      else out[i] = " ";
      continue;
    }
    if (inTemplateText) {
      if (c === "\\") { out[i] = " "; if (code[i + 1] !== "\n") out[i + 1] = " "; i++; continue; }
      if (c === "`") stack.pop();
      else if (c === "$" && code[i + 1] === "{") { stack.push("{"); i++; }
      else if (c !== "\n") out[i] = " ";
      continue;
    }
    if (c === "'" || c === '"') quote = c;
    else if (c === "`") stack.push("`");
    else if (c === "{" && stack.length) stack.push("{");
    else if (c === "}" && stack.length) stack.pop();
  }
  return out.join("");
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

  // JS / TS. Code positions only: the text of a string or template literal is not code (a template's `${...}` is), and
  // neither is a match followed by a backslash (a regex literal such as /new Function\(/).
  const blank = codeOnly(code);
  const codeMatches = (re) => [...blank.matchAll(re)].filter((m) => blank[m.index + m[0].length] !== "\\");

  // Imports: every static, dynamic, re-export and require form; each specifier must be on the allow-list.
  const checkSpec = (index, spec, clause, form) => {
    const bare = spec.replace(/^node:/, "");
    if (FS_MODULES.includes(bare)) {
      if (form !== "static") return refuse(index, `${form} of ${spec} (fs only as named read imports; founder approval)`, spec);
      const named = clause.match(/^\s*(?:type\s+)?\{([^}]*)\}\s*$/);
      if (!named) return refuse(index, `fs imported whole or by default from ${spec} (only named read functions; founder approval)`, clause);
      for (const part of named[1].split(",").map((x) => x.trim()).filter(Boolean)) {
        const name = part.replace(/^type\s+/, "").split(/\s+as\s+/)[0].trim();
        if (!FS_READS.includes(name)) refuse(index, `fs ${name} from ${spec}: a write, open or other non-read fs call needs the founder's per-file approval`, part);
      }
      return;
    }
    if (/^\.\.?\//.test(spec)) return; // the repo's own code and test helpers (path names are checked separately)
    if (/(^|\/)\.\.(\/|$)/.test(spec) || !ALLOWED_MODULES.some((a) => (a.endsWith("/*") ? spec.startsWith(a.slice(0, -1)) : spec === a || spec === `node:${a}`))) {
      refuse(index, `imports ${spec} (not on the allow-list; founder approval)`, spec);
    }
  };
  for (const m of code.matchAll(/\b(?:import|export)\s+(?!\()([^;'"`]*?)\s*\bfrom\s*(['"])([^'"]+)\2/g)) checkSpec(m.index, m[3], m[1].replace(/^type\s+/, ""), "static");
  for (const m of code.matchAll(/\bimport\s*(['"])([^'"]+)\1/g)) checkSpec(m.index, m[2], "", "side-effect import");
  for (const m of codeMatches(/(?<![\w$.])(import|require)\b/g)) {
    const rest = code.slice(m.index + m[1].length);
    if (m[1] === "import" && !/^\s*\(/.test(rest)) {
      if (/^\s*\.\s*meta\b/.test(rest) || /^\s+[\w*{'"]/.test(rest)) continue; // a static import / import.meta
      refuse(m.index, "import used as a value", rest.slice(0, 40));
      continue;
    }
    const lit = rest.match(/^\s*\(\s*(['"])([^'"\n]+)\1\s*\)/);
    if (!lit) refuse(m.index, `${m[1]}() of a computed name, or ${m[1]} used as a value`, m[1] + rest.slice(0, 40));
    else checkSpec(m.index, lit[2], "", m[1] === "import" ? "dynamic import()" : "require()");
  }

  // Reflective routes to a capability the import list does not grant.
  const REFLECT = [
    [/(?<![\w$.])(eval|Function|Reflect|createRequire|getBuiltinModule|Bun|Deno|WebAssembly|__non_webpack_require__)\b/g, "dynamic code or loader access"],
    [/\.\s*(constructor|__proto__|prototype|getBuiltinModule|binding|_linkedBinding|dlopen|mainModule)\b/g, "dynamic code or loader access"],
    [/(?<![\w$.])module\s*\.|\bObject\s*\.\s*(getPrototypeOf|getOwnPropertyDescriptors?|setPrototypeOf)\b/g, "dynamic code or loader access"],
    [/(?<=[\w$)\]](?<!\b(?:of|in|return|case|yield|await|typeof|void|delete|throw|new|else|do|instanceof))\s*)\[[^\]\n]*(['"`])[^\]\n]*\1\s*\+[^\]\n]*\]|(?<=[\w$)\]](?<!\b(?:of|in|return|case|yield|await|typeof|void|delete|throw|new|else|do|instanceof))\s*)\[[^\]\n]*\+\s*(['"`])[^\]\n]*\]/g, "a computed member built from a string"],
  ];
  for (const [re, rule] of REFLECT) for (const m of codeMatches(re)) refuse(m.index, rule, m[0]);
  for (const l of literals(src)) if (/^(constructor|__proto__|prototype|getBuiltinModule)$/.test(l.text)) refuse(l.index, `the string "${l.text}" (a key for a computed member)`, l.text);
  // globalThis / global: only a plain `.name` (or `(globalThis as {...}).name`) that is not a capability.
  for (const m of codeMatches(/(?<![\w$.])(globalThis|global)\b/g)) {
    const rest = code.slice(m.index + m[1].length);
    const member = rest.match(/^\s*(?:as\s+\{[^}]*\}\s*\)\s*)?\.\s*([A-Za-z_$][\w$]*)/)?.[1];
    if (!member || GLOBAL_CAPS.includes(member)) refuse(m.index, `${m[1]} used whole, computed or for ${member ?? "an unnamed member"}`, m[1] + rest.slice(0, 40));
  }
  // The network: the globals by name, whether called or taken as a value (an object key `fetch:` or `x.fetch` is a fake).
  for (const m of codeMatches(/(?<![\w$.])(?<!\btypeof\s+)(fetch|WebSocket|XMLHttpRequest|EventSource)\b(?!\s*:(?!:))/g)) refuse(m.index, "network access", m[0]);

  // process: only `process.env.<allowed>` / `process.env["<allowed>"]`; any other use (getBuiltinModule, binding,
  // cwd, chdir, argv, the object itself) refuses.
  for (const m of codeMatches(/(?<![\w$.])process\b/g)) {
    const env = code.slice(m.index).match(/^process\s*\.\s*env\b(\s*\.\s*([A-Za-z_$][\w$]*)|\s*\[\s*(['"])([^'"]+)\3\s*\])?/);
    if (!env) {
      refuse(m.index, "process used for something other than process.env.<allowed name>", code.slice(m.index, m.index + 40));
      continue;
    }
    const name = env[2] ?? env[4];
    if (!name) refuse(m.index, "process.env used whole or by a computed name", env[0]);
    else if (!ENV_ALLOWED.test(name)) refuse(m.index, `process.env.${name} (only ${ENV_ALLOWED.source} may be read or set)`, env[0]);
  }

  // mkdtemp is a read-only-enough import (it makes an empty directory), but only under the OS temp dir.
  for (const m of codeMatches(/(?<![\w$])mkdtemp(?:Sync)?\s*\(([^;\n]*)/g)) {
    if (!/tmpdir\s*\(\s*\)/.test(m[1])) refuse(m.index, "mkdtemp outside os.tmpdir()", m[0]);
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
