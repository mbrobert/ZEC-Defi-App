#!/usr/bin/env node
// RT-20261128-13: flags commits that change a money path without the `Money-path: yes` line that triggers the
// money-path review (CLAUDE.md "How a session works" step 5). Read-only: runs `git log` and prints; it installs no hook.
//
//   node scripts/check-money-path-lines.mjs <rev-range>        e.g. origin/main..HEAD, or <cursor>..origin/main
//       → exit 0 when every commit touching a money-path file carries the line (or `Money-path: no — <reason>`),
//         exit 1 listing the ones that do not, exit 2 on a git error.
//
// What counts as a money path (CLAUDE.md: guard, venue, keeper, grants, CCTP, deposit addresses, exit/entry quotes,
// the program): the patterns below. A false positive costs one line in a commit message; a miss costs a review.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const MONEY_PATHS = [
  /^contracts\/src\//,
  /^contracts\/script\//,
  /^agent\/src\//,
  /^solana\/programs\//,
  /^packages\/shared\/src\/(base|cctp|chains|collateral|fees|health|nearIntents|nearIntentsExit|oneClickRead|perps|pools|solana|zecExit|zecForms|zecRoutes|b20)\.ts$/,
  /^web\/lib\/(execute|exit|entry|entryGuard|quote|cbzec|crosschain|cow|keeper|plan|math|wizard|b20|signingOff|inflight)\.ts$/,
  /^web\/lib\/abi\//,
  /^web\/lib\/solana\/(execute|exit|instructions|plan|loop|sign-gate|signState|addresses|oracles|farms)\.ts$/,
  // RT-20261203-8: files on a signing path the list above missed — the deployment pins the web signs over, the
  // pages that call `useWriteContract` / `sendTransaction`, the reads beside them, the ZEC-address checksum a
  // bridge-out pays to, and the field where that address is entered. (The Solana env/reads are the same shape as
  // their EVM twins.)
  /^web\/lib\/env\.ts$/,
  /^web\/lib\/reads\.ts$/,
  /^web\/app\/(dashboard|solana)\/page\.tsx$/,
  /^web\/components\/ZecExitStep\.tsx$/,
  /^packages\/shared\/src\/zcashAddress\.ts$/,
  /^web\/lib\/solana\/(env|reads)\.ts$/,
  /^web\/app\/(new|solana\/new|spot)\//,
  /^web\/components\/(wizard|solana\/wizard)\//,
];
const LINE = /^Money-path:\s*(yes|no\b.*\S)/im;

export const isMoneyPath = (file) => MONEY_PATHS.some((re) => re.test(file));

/** `log` is `git log --format=%x00%H%x01%B%x02 --name-only` output. */
export function findMissing(log) {
  const out = [];
  for (const chunk of log.split("\0").slice(1)) {
    const [sha, rest] = chunk.split("\x01");
    const [body, files = ""] = rest.split("\x02");
    const touched = files.split("\n").map((f) => f.trim()).filter(isMoneyPath);
    if (touched.length && !LINE.test(body)) out.push({ sha: sha.slice(0, 7), subject: body.trim().split("\n")[0], files: touched });
  }
  return out;
}

export function main(argv, out = console.log, git = (args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 << 20 })) {
  const range = argv[0];
  if (!range) {
    out("usage: node scripts/check-money-path-lines.mjs <rev-range>");
    return 2;
  }
  let log;
  try {
    log = git(["log", "--no-merges", "--format=%x00%H%x01%B%x02", "--name-only", range]);
  } catch (e) {
    out(`git log ${range}: ${e.message}`);
    return 2;
  }
  const missing = findMissing(log);
  for (const m of missing) out(`${m.sha} ${m.subject}\n    no "Money-path: yes" line, touches ${m.files.slice(0, 4).join(", ")}${m.files.length > 4 ? ` and ${m.files.length - 4} more` : ""}`);
  if (!missing.length) out(`every money-path commit in ${range} carries its Money-path line`);
  return missing.length ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exit(main(process.argv.slice(2)));
