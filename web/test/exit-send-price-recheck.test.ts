/**
 * RT-20261129-4: the bridge-out's USDC → ZEC quote was checked against ZEC's price once, when it was issued, and Send
 * stayed open up to the quote's deadline. The send gate the page asks at the click (and that `runBaseExit` asks again
 * after its sweep, right before the transfer) now reads the price fresh from the chain and refuses on it. A Solana
 * ZEC exit is not priced and does not read it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const src = readFileSync(join(__dirname, "..", "components", "ZecExitStep.tsx"), "utf8");
const recheck = src.slice(src.indexOf("const recheckNow"), src.indexOf("const gate = submitted"));

test("the click's re-check reads the price fresh and refuses on it, after the status gate, for USDC only", () => {
  assert.ok(recheck.length > 0, "recheckNow is where it was");
  const read = recheck.indexOf("readZecScopeCheckedPrice(connection)");
  const priced = recheck.indexOf("exitPriceRefusal(issued, fresh, Date.now())");
  assert.ok(read > 0 && priced > read, "a fresh read, then the price check on it");
  assert.ok(recheck.indexOf("exitSendRefusal(") < read, "the status gate comes first: a disowned address never waits on a price read");
  assert.match(recheck, /issued\.origin === "zecSolana"\) return gate/, "a Solana ZEC exit is not priced");
});

test("Send asks the re-check at the click, and the Base run asks it again after the sweep, before the transfer", () => {
  const send = src.slice(src.indexOf("const doSend = async"), src.indexOf("return (", src.indexOf("const doSend = async")));
  assert.match(send, /const pre = await recheckNow\(\)/);
  assert.match(send, /send\(issued, \(id\) => setSubmitted\(id\), recheckNow\)/);
  const exit = readFileSync(join(__dirname, "..", "lib", "exit.ts"), "utf8");
  const run = exit.slice(exit.indexOf("export async function runBaseExit"), exit.indexOf("export function isEvmWalletRefusal"));
  assert.ok(run.indexOf("await recheck()") > run.indexOf("encodeSweepUsdcToWallet") && run.indexOf("await recheck()") < run.indexOf("baseExitTransferSpec(q)"));
});
