/**
 * Next up 152 (review of 867f2f2): two ways an open could be signed twice, or a cancelled one called opened.
 *
 * 1. A reload after an open whose result was never read: nothing told runOpen an open was out, so Start (after
 *    re-walking the wizard) signed a second permit and a second open of the same size. The guard is its own browser
 *    record (`oilskin.openSent`), written and cleared by runOpen itself — a dashboard flow writing the shared in-flight
 *    record cannot lift it, and it does not depend on React updaters running.
 * 2. viem's waitForTransactionReceipt (2.56.3, actions/public/waitForTransactionReceipt.ts) resolves a REPLACED
 *    transaction with the replacement's receipt and says so only through `onReplaced`. A wallet "cancel" is a 0-value
 *    self-send that succeeds, so the open read as landed and the flow went on to the keeper's steps.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Address, Hex } from "viem";
import { CHAIN_ID } from "@zyo/shared";
import { buildOpenPlan, DEMO_DEPLOYMENT, type Deployment, type OpenPlanInput, type WriteSpec } from "../lib/plan";
import { isReceiptNotFound, runOpen, waitForOwnReceipt, type RunContext, type StepEvent } from "../lib/execute";
import { clearInflight, clearOpenSent, markOpenLanded, markOpenSent, saveInflight, sentOpenOf } from "../lib/inflight";
import type { ReadClient } from "../lib/reads";

const OWNER = "0x1111111111111111111111111111111111111111" as Address;
const OTHER = "0x3333333333333333333333333333333333333333" as Address;
const ACCOUNT = "0x2222222222222222222222222222222222222222" as Address;
const SIG = ("0x" + "cd".repeat(65)) as Hex;
const HASH = ("0x" + "11".repeat(32)) as Hex;
const REPLACEMENT = ("0x" + "22".repeat(32)) as Hex;
/** The guard is one record per wallet (review of Next up 152). */
const KEY = `oilskin.openSent:${OWNER.toLowerCase()}`;

const input = (over: Partial<OpenPlanInput> = {}): OpenPlanInput => ({
  owner: OWNER,
  strategy: "hold",
  accountDeployed: false,
  predictedAccount: ACCOUNT,
  collateral: "cbBTC",
  collateralAmount: "0.5",
  borrowUsdc: 15000,
  enginePoolId: undefined,
  poolLabel: "WETH/USDC",
  lpParams: { rangeWidthBps: 1500, rebalanceDelayHours: 12, autoCompoundEnabled: true },
  deployment: { ...DEMO_DEPLOYMENT, demo: false } as Deployment,
  deadline: 1_800_000_000,
  bandToleranceBps: 100,
  keeperProtection: false,
  ...over,
});

type Rc = Awaited<ReturnType<RunContext["wallet"]["waitForReceipt"]>>;

function ctx(receipt: (hash: Hex) => Rc | Promise<Rc> = () => ({ status: "success" }), onWrite?: (spec: WriteSpec) => void) {
  const writes: WriteSpec[] = [];
  const typed: unknown[] = [];
  const read: ReadClient = {
    async multicall() {
      throw new Error("no multicall");
    },
    async readContract(c) {
      if (c.functionName === "allowance") return 2n ** 256n - 1n;
      if (c.functionName === "venueOf") return "0x00000000000000000000000000000000000a4e01";
      // No lending-contract change announced (Next up 44's sign-time check).
      if (c.functionName === "pendingVenue") return { venue: "0x0000000000000000000000000000000000000000", priceFeed: "0x0000000000000000000000000000000000000000", eta: 0n };
      if (c.functionName === "pendingPreviousVenueRemoval") return { venue: "0x0000000000000000000000000000000000000000", eta: 0n };
      if (c.functionName === "previousVenues") return [];
      throw new Error(`unexpected ${c.functionName}`);
    },
    async getCode(a) {
      // The input says the account is new (Next up 45 re-reads that at sign time); every other contract has code.
      return a.address.toLowerCase() === ACCOUNT.toLowerCase() ? "0x" : "0x60";
    },
  };
  const c: RunContext = {
    wallet: {
      chainId: CHAIN_ID,
      async writeContract(spec) {
        writes.push(spec);
        onWrite?.(spec);
        return HASH;
      },
      async signTypedData(td) {
        typed.push(td);
        return SIG;
      },
      async waitForReceipt(h) {
        return receipt(h);
      },
    },
    read,
    gas: { estimateGas: async () => 200_000n, getGasPrice: async () => 1_000_000n, getBalance: async () => 10n ** 18n },
    owner: OWNER,
    ethPriceUsd: 3000,
    nowSeconds: () => 1_700_000_000,
  };
  return { c, writes, typed };
}

/** A fake browser store, as redteam-surface's inflight test uses. */
function withStore<T>(fn: (store: Map<string, string>) => Promise<T>): Promise<T> {
  const store = new Map<string, string>();
  (globalThis as { window?: unknown }).window = { localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) } };
  return fn(store).finally(() => delete (globalThis as { window?: unknown }).window);
}

const isOpen = (w: WriteSpec) => w.functionName === "createAccountAndExec" || w.functionName === "execWithCallback";
const openStep = (i = input()) => buildOpenPlan(i).find((p) => p.kind === "open")!.step;
const openRecord = (store: Map<string, string>) => {
  const raw = store.get(KEY);
  return raw ? (JSON.parse(raw) as { hash: Hex; landed: boolean }) : null;
};

test("152: after a reload, an open this wallet sent and never read stops runOpen before any read or prompt", () =>
  withStore(async () => {
    markOpenSent(OWNER, 2, HASH);
    const { c, writes, typed } = ctx();
    const ev: StepEvent[] = [];
    const res = await runOpen(c, input(), buildOpenPlan(input()), (e) => ev.push(e));
    assert.equal(res, null);
    assert.equal(writes.length + typed.length, 0, "no approve, no permit, no open");
    assert.equal(ev[0]?.type, "blocked");
    assert.equal((ev[0] as { step: number }).step, openStep(), "named at this plan's open step");
    const reason = (ev[0] as { reason: string }).reason;
    assert.ok(reason.includes(HASH), reason);
    assert.match(reason, /Nothing was signed/);
  }));

test("152: an open that LANDED whose later steps never finished (tab closed, or a throw after it) stops runOpen too", () =>
  withStore(async () => {
    markOpenSent(OWNER, 2, HASH);
    markOpenLanded(OWNER, HASH);
    const { c, writes, typed } = ctx();
    const ev: StepEvent[] = [];
    assert.equal(await runOpen(c, input(), buildOpenPlan(input()), (e) => ev.push(e)), null);
    assert.equal(writes.length + typed.length, 0);
    assert.match((ev[0] as { reason: string }).reason, /landed.*Positions/);
  }));

test("152: a dashboard flow writing or clearing the shared in-flight record does not lift the open guard", () =>
  withStore(async () => {
    markOpenSent(OWNER, 2, HASH);
    saveInflight({ id: "unwind-x", kind: "unwind", wallet: OWNER, createdAt: "x", updatedAt: "x", summary: "close", steps: [{ step: 1, kind: "unwind", title: "Close", state: "done" }], completedAt: "x" });
    clearInflight();
    const { c, writes } = ctx();
    assert.equal(await runOpen(c, input(), buildOpenPlan(input()), () => {}), null);
    assert.equal(writes.length, 0);
  }));

test("152 controls: another wallet's open, a malformed record, or none → the open goes ahead", async () => {
  const setups: ((s: Map<string, string>) => void)[] = [
    () => markOpenSent(OTHER, 2, HASH),
    (s) => s.set(KEY, "{not json"),
    (s) => s.set(KEY, JSON.stringify({ wallet: OWNER, step: 2, hash: "0x12", landed: false })),
    (s) => s.set(KEY, JSON.stringify({ wallet: OWNER, step: 2, hash: HASH })),
    () => {},
  ];
  for (const [n, setup] of setups.entries()) {
    await withStore(async (store) => {
      setup(store);
      const { c, writes } = ctx();
      assert.deepEqual(await runOpen(c, input(), buildOpenPlan(input()), () => {}), { account: ACCOUNT }, `setup ${n}`);
      assert.equal(writes.filter(isOpen).length, 1);
    });
  }
});

test("152: sentOpenOf matches the wallet case-insensitively and reads sent / landed; clearOpenSent forgets it", () =>
  withStore(async () => {
    assert.equal(sentOpenOf(OWNER), null);
    markOpenSent(OWNER, 3, HASH);
    assert.deepEqual(sentOpenOf(OWNER.toUpperCase().replace("0X", "0x")), { step: 3, hash: HASH, landed: false });
    assert.equal(sentOpenOf(OTHER), null);
    markOpenLanded(OTHER, HASH);
    assert.equal(sentOpenOf(OWNER)?.landed, false, "another wallet cannot mark this one landed");
    markOpenLanded(OWNER, REPLACEMENT);
    assert.equal(sentOpenOf(OWNER)?.landed, false, "only the open that was read can be marked landed");
    markOpenLanded(OWNER, HASH);
    assert.equal(sentOpenOf(OWNER)?.landed, true);
    clearOpenSent(OWNER, REPLACEMENT);
    assert.ok(sentOpenOf(OWNER), "a clear naming another open leaves this one");
    clearOpenSent(OTHER);
    assert.ok(sentOpenOf(OWNER), "another wallet's clear leaves this one");
    clearOpenSent(OWNER);
    assert.equal(sentOpenOf(OWNER), null);
  }));

test("152: runOpen writes the guard itself — sent when the open is broadcast, landed once it reads, cleared when the flow ends", () =>
  withStore(async (store) => {
    const seen: (ReturnType<typeof openRecord>)[] = [];
    // The receipt wait sees what was written at broadcast; the write after the open (the grant, when there is one)
    // would see "landed". Here: hold, no keeper, so the flow ends right after the open.
    const { c } = ctx(() => {
      seen.push(openRecord(store));
      return { status: "success" };
    });
    assert.deepEqual(await runOpen(c, input(), buildOpenPlan(input()), () => {}), { account: ACCOUNT });
    const atOpen = seen.find((r) => r?.hash === HASH);
    assert.ok(atOpen && atOpen.landed === false, JSON.stringify(seen)); // under this wallet's own key
    assert.equal(store.get(KEY), undefined, "a finished flow leaves no guard");
  }));

test("152: an open whose receipt reads reverted clears the guard (nothing opened, starting again is right)", () =>
  withStore(async (store) => {
    const { c } = ctx((h) => ({ status: openRecord(store)?.hash === h ? "reverted" : "success" }));
    assert.equal(await runOpen(c, input(), buildOpenPlan(input()), () => {}), null);
    assert.equal(store.get(KEY), undefined);
  }));

test("152: an open whose receipt read throws (Next up 46's unconfirmed) keeps the guard as sent, unread", () =>
  withStore(async (store) => {
    const { c } = ctx(async (h) => {
      if (openRecord(store)?.hash === h) throw new Error("HTTP request failed. Status: 429");
      return { status: "success" };
    });
    const res = await runOpen(c, input(), buildOpenPlan(input()), () => {});
    assert.ok(res?.unconfirmed);
    assert.deepEqual(sentOpenOf(OWNER), { step: openStep(), hash: HASH, landed: false });
  }));

test("152: a cancelled open (the wallet's 0-value self-send succeeded in its place) is not opened, and the guard is cleared", () =>
  withStore(async (store) => {
    const i = input({ keeperProtection: true, deployment: { ...DEMO_DEPLOYMENT, demo: false, keeper: "0x9999999999999999999999999999999999999999" } as Deployment });
    const { c, writes } = ctx(() => ({ status: "success", replaced: "cancelled" }));
    const ev: StepEvent[] = [];
    const res = await runOpen(c, i, buildOpenPlan(i), (e) => ev.push(e), [{ token: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", amountPerPeriod: 1n }]);
    assert.equal(res, null, "nothing was opened: starting again is right");
    assert.equal(writes.length, 1, "the open only — no keeper allow, no grant after an open that did not run");
    assert.ok(!ev.some((e) => e.type === "done" && e.step === openStep(i)), "the open is never marked done");
    const f = ev.find((e) => e.type === "failed" && e.step === openStep(i)) as { error: string } | undefined;
    assert.match(f?.error ?? "", /cancelled/);
    assert.equal(store.get(KEY), undefined);
  }));

test("152: a replaced open (another call at the same nonce) is not opened either; a repriced one (sped up) is", async () => {
  assert.equal(await runOpen(ctx(() => ({ status: "success", replaced: "replaced" })).c, input(), buildOpenPlan(input()), () => {}), null);
  assert.deepEqual(await runOpen(ctx(() => ({ status: "success", replaced: "repriced" })).c, input(), buildOpenPlan(input()), () => {}), { account: ACCOUNT });
});

test("152: waitForOwnReceipt hands viem's onReplaced reason back with the receipt's status", async () => {
  const fake = (reason?: "cancelled" | "replaced" | "repriced") => ({
    async waitForTransactionReceipt(a: { hash: Hex; onReplaced?: (r: { reason: "cancelled" | "replaced" | "repriced" }) => void }) {
      // viem calls onReplaced, then resolves with the REPLACEMENT's receipt (a cancel succeeds).
      if (reason) a.onReplaced?.({ reason });
      return { status: "success" as const, transactionHash: reason ? REPLACEMENT : a.hash };
    },
  });
  assert.deepEqual(await waitForOwnReceipt(fake(), HASH), { status: "success" });
  assert.deepEqual(await waitForOwnReceipt(fake("cancelled"), HASH), { status: "success", replaced: "cancelled" });
  assert.deepEqual(await waitForOwnReceipt(fake("repriced"), HASH), { status: "success", replaced: "repriced" });
});

test("152: isReceiptNotFound is true only for the node saying it has no receipt — never a 429, a timeout or an HTTP error", () => {
  const named = (name: string, cause?: unknown) => Object.assign(new Error(name), { name, cause });
  assert.equal(isReceiptNotFound(named("TransactionReceiptNotFoundError")), true);
  assert.equal(isReceiptNotFound(named("ContractFunctionExecutionError", named("TransactionReceiptNotFoundError"))), true);
  assert.equal(isReceiptNotFound(named("HttpRequestError")), false);
  assert.equal(isReceiptNotFound(named("TimeoutError")), false);
  assert.equal(isReceiptNotFound(new Error("HTTP request failed. Status: 429")), false);
  assert.equal(isReceiptNotFound(new Error("Transaction receipt with hash 0x… could not be found")), false, "words alone are not the error");
  assert.equal(isReceiptNotFound(undefined), false);
});

test("review of 152: another wallet's open in this browser neither overwrites nor clears this wallet's guard", () =>
  withStore(async () => {
    markOpenSent(OWNER, 2, HASH);
    const other = ctx();
    other.c.owner = OTHER;
    assert.deepEqual(await runOpen(other.c, input({ owner: OTHER }), buildOpenPlan(input({ owner: OTHER })), () => {}), { account: ACCOUNT }, "the other wallet opens");
    assert.deepEqual(sentOpenOf(OWNER), { step: 2, hash: HASH, landed: false }, "this wallet's guard is untouched");
    const mine = ctx();
    assert.equal(await runOpen(mine.c, input(), buildOpenPlan(input()), () => {}), null, "and still refuses");
  }));

test("review of 152: a flow ending in one tab never clears the guard another tab wrote for its own open", () =>
  withStore(async (store) => {
    // Tab A's open (HASH) is broadcast; before its flow ends, tab B (same wallet, passed its check earlier) writes its
    // own open. A's flow ending must leave B's record.
    const { c } = ctx(() => {
      store.set(KEY, JSON.stringify({ step: 2, hash: REPLACEMENT, landed: false }));
      return { status: "success" };
    });
    assert.deepEqual(await runOpen(c, input(), buildOpenPlan(input()), () => {}), { account: ACCOUNT });
    assert.deepEqual(sentOpenOf(OWNER), { step: 2, hash: REPLACEMENT, landed: false });
  }));

const NEW = readFileSync(join(__dirname, "..", "app", "new", "page.tsx"), "utf8");
const DASH = readFileSync(join(__dirname, "..", "app", "dashboard", "page.tsx"), "utf8");
const SIGN = readFileSync(join(__dirname, "..", "components", "wizard", "SignStep.tsx"), "utf8");
const EXEC = readFileSync(join(__dirname, "..", "lib", "execute.ts"), "utf8");

test("152: /new and the dashboard wait for receipts through waitForOwnReceipt (viem's onReplaced kept), never the bare wait", () => {
  for (const [name, src] of [["/new", NEW], ["dashboard", DASH]] as const) {
    assert.match(src, /waitForReceipt: \(hash\) => waitForOwnReceipt\(publicClient, hash\)/, name);
    assert.doesNotMatch(src, /waitForTransactionReceipt\(\{ hash \}\)/, name);
  }
});

test("152: SignStep — a reload shows the unread-open panel (account unknown) or the landed panel in place of Start", () => {
  const mount = SIGN.slice(SIGN.indexOf("// Resume:"), SIGN.indexOf("// Persist every change"));
  assert.match(mount, /sentOpenOf\(owner\)/);
  assert.match(mount, /showUnreadOpen\(sent\)/);
  const helper = SIGN.slice(SIGN.indexOf("function showUnreadOpen"), SIGN.indexOf("function showUnreadOpen") + 900);
  assert.match(helper, /setUnconfirmed\(\{[^}]*account: null/);
  assert.match(mount, /setLandedOpen\(/);
  // Review of 152: never on a mount that started a flow (a reconnect or flicker mid-flow), and a wallet switch drops
  // the previous wallet's after-reload panels.
  assert.match(mount, /if \(mode !== "live" \|\| startedHere\.current\) return;/);
  // Round two/three: a real wallet switch remounts SignStep on /new, so nothing of the previous wallet's flow carries
  // over — keyed by the last CONNECTED wallet, never s.address (a lock maps it to the demo owner and back, and a remount
  // then would forget a running flow, its panel or its done card).
  assert.match(NEW, /<SignStep key=\{signWallet\} calls=\{/);
  assert.match(NEW, /if \(s\.connected\) setSignWallet\(s\.address\.toLowerCase\(\)\);/);
  assert.doesNotMatch(NEW, /<SignStep key=\{s\.address\}/);
  // Round three: one open run at a time from this tab, across remounts — Start stays shut while another is unsettled.
  const startFn = SIGN.slice(SIGN.indexOf("async function start"), SIGN.indexOf("return (\n"));
  assert.match(startFn, /if \(countsAsOpenRun\) addOpenRun\(1\);/);
  assert.match(startFn, /finally \{\s*if \(countsAsOpenRun\) addOpenRun\(-1\);/);
  // Round four: the count holds only an OPEN (never a dashboard close, revoke or grant), said in a sentence; and while the
  // wallet is locked the kept mount stays live under the last connected wallet, paused — no simulation, prompt or release.
  assert.match(SIGN, /const blockedByOtherOpen = flowKind === "open" && openRunBusy && !running;/);
  assert.match(SIGN, /data-testid="sign-other-open"/);
  assert.match(NEW, /const signLocked = !!signWallet && !s\.connected;/);
  assert.match(NEW, /mode=\{signLocked \? "live" : s\.mode\} paused=\{signLocked\}/);
  assert.match(NEW, /owner=\{signLocked \? \(signWallet as Address\) : s\.address\}/);
  // Round five: while locked the Sign step keeps the last LIVE plan (never the demo owner's rebuilt one), the
  // signing-off note is not shown for it, and after a reconnect Start waits for the live reads Review's Next waits for.
  assert.match(NEW, /if \(s\.connected\) lastLivePlan\.current = \{ calls, summary \};/);
  assert.match(NEW, /calls=\{signLocked && lastLivePlan\.current \? lastLivePlan\.current\.calls : calls\}/);
  assert.match(NEW, /s\.mode === "live" && \(!!accountUnread \|\| \(state\.keeperProtection && keeperAssetVenues === undefined\)\)/);
  assert.match(NEW, /waiting=\{liveReadsPending\}/);
  assert.match(SIGN, /disabled=\{running \|\| blockedByOtherOpen \|\| paused \|\| !!waiting \|\| !signable\}/);
  assert.match(SIGN, /\{!signable && !finished && !paused && \(/);
  assert.match(SIGN, /disabled=\{recheck\.busy \|\| paused\}/);
  assert.match(SIGN, /!openReverted && !openLanded && !paused && \(/);
  assert.match(SIGN, /\{!paused && \(\s*<button className="btn-ghost" data-testid="sign-open-landed-dismiss"/);
  assert.match(SIGN, /data-testid="sign-paused"/);
  assert.match(SIGN.slice(SIGN.indexOf("async function start")), /startedHere\.current = true;/);
  assert.doesNotMatch(SIGN, /goes on on-chain either way/, "a sent open may still be dropped: the words never say it goes on");
  // Start is offered only when neither panel is up.
  assert.match(SIGN, /\{unconfirmed && !finished \? \(/);
  assert.match(SIGN, /\) : landedOpen && !finished \? \(/);
});

test("152: forgetting an unread open is offered only after a reload AND a node that has no receipt, and leads to a fresh page", () => {
  const gate = SIGN.match(/\{(unconfirmed\.account === null && recheck\.notFound[^\n]*) && \(/);
  assert.ok(gate, "the forget gate names the reload and the node's not-found answer");
  assert.match(gate![1]!, /!recheck\.busy/);
  assert.match(gate![1]!, /!openReverted/);
  assert.match(gate![1]!, /!openLanded/);
  const forget = SIGN.slice(SIGN.indexOf('data-testid="sign-forget-open"') - 200, SIGN.indexOf('data-testid="sign-forget-open"') + 200);
  assert.match(forget, /href="\/new"/, "a fresh page, as Next up 46's review asked — never Start on this one");
  assert.match(forget, /clearOpenSent\(owner, unconfirmed\.hash\)/);
  // A sped-up open landed under another hash: the owner who sees it on Positions has an honest release too.
  assert.match(SIGN, /data-testid="sign-open-seen" onClick=\{\(\) => clearOpenSent\(owner, unconfirmed\.hash\)\}/);
  assert.match(SIGN, /replaced by a cancel/);
  // Round two: the "shows it" release has the same not-pending condition as the forget one.
  assert.match(SIGN, /If the transaction link says it was replaced \(sped up\) — not pending — and Positions shows this position, it landed\./);
  assert.doesNotMatch(SIGN, /clearOpenSent\(\)/, "every release names its wallet");
  assert.match(SIGN, /notFound: isReceiptNotFound\(e\)/, "the flag comes from the error itself, not its words");
  // The in-session panel has no way back to Start on this page (Next up 46).
  assert.doesNotMatch(SIGN, /setUnconfirmed\(null\)/);
});

test("152: the landed panel's release is an explicit Dismiss, and start() does not hide it", () => {
  const landed = SIGN.slice(SIGN.indexOf('data-testid="sign-open-landed"'), SIGN.indexOf('data-testid="sign-open-landed"') + 1600);
  assert.match(landed, /clearOpenSent\(owner, landedOpen\.hash\);\s*setLandedOpen\(null\)/);
  const start = SIGN.slice(SIGN.indexOf("async function start"), SIGN.indexOf("return (\n"));
  assert.doesNotMatch(start, /setLandedOpen\(null\)/, "start() never hides the landed panel");
  // Review of 152: a refusal for a landed open shows the panel its words point to.
  assert.match(start, /const g = sentOpenOf\(owner\);\s*if \(g\?\.landed\) setLandedOpen\(g\);\s*else if \(g\) showUnreadOpen\(g\);/);
});

test("152: runOpen reads the browser only through the four open-guard helpers, and only to refuse", () => {
  // Every way execute.ts could reach the browser record: one named import, exactly these four names.
  const all = [...EXEC.matchAll(/["'][^"']*\binflight(?:\.[jt]sx?)?["']/g)];
  assert.equal(all.length, 1, "one import of the browser record");
  const imp = EXEC.match(/import \{([^}]*)\} from "\.\/inflight";/);
  assert.ok(imp, "execute.ts imports from ./inflight by name");
  assert.deepEqual(imp![1]!.split(",").map((s) => s.trim()).filter(Boolean).sort(), ["clearOpenSent", "markOpenLanded", "markOpenSent", "sentOpenOf"]);
  assert.equal((EXEC.match(/sentOpenOf\(/g) ?? []).length, 1, "read once, at the top of runOpen");
});

test("final review of 152: a reviewed plan's open, once broadcast, uses up the review in the page — a remounted Sign step cannot sign it again", () => {
  const run = NEW.slice(NEW.indexOf("const run = async (emit: Emit) => {"), NEW.indexOf("// Round five of the review of Next up 152"));
  // Tapped in the page (which outlives every Sign step mount), on the open step's broadcast.
  assert.match(run, /const openStep = calls\.find\(\(c\) => c\.kind === "open"\)\?\.step;/);
  assert.match(run, /if \(e\.type === "submitted" && e\.step === openStep\) \{\s*setSignedFor\(null\);\s*setOpenedFromHere\(true\);\s*setState\(\(st\) => \(\{ \.\.\.st, acknowledged: false \}\)\);/);
  assert.match(run, /planInput,\s*calls,\s*tap,/, "runOpen gets the tapped emit");
  // The next Start for that plan fails run()'s existing check (signedFor !== ackKey) and goes back to Review, saying why.
  assert.match(run, /signedFor !== ackKey/);
  assert.match(NEW, /An open of this plan was already sent from this page, so nothing was signed again\./);
});
