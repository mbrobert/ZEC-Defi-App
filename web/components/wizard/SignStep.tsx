"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { Address, Hex } from "viem";
import { shortAddress } from "@zyo/shared";
import { BASE_CHAIN } from "@/lib/chain";
import { isReceiptNotFound, type Emit, type OpenResult, type StepEvent } from "@/lib/execute";
import type { QuotedSwap } from "@/lib/plan";
import type { GasAssessment } from "@/lib/gas";
import { clearInflight, clearOpenSent, isInterrupted, loadInflight, saveInflight, sentOpenOf, type InflightFlow, type InflightStep, type OpenSent } from "@/lib/inflight";
import { planIsSignable, type PlannedCall } from "@/lib/plan";
import { useMode } from "@/lib/mode";
import type { SigningOff } from "@/lib/signingOff";
import Chip from "@/components/Chip";

type StepState = InflightStep["state"];

/**
 * Review of Next up 152 (round three): open runs in flight in this tab, across SignStep mounts. A wallet switch remounts
 * SignStep while the previous wallet's run may still be driving wallet prompts; Start stays shut until it settles, so
 * two opens never run at once from one page.
 */
let openRunsInFlight = 0;
const openRunListeners = new Set<() => void>();
function addOpenRun(d: 1 | -1) {
  openRunsInFlight += d;
  for (const l of openRunListeners) l();
}
function subscribeOpenRuns(l: () => void) {
  openRunListeners.add(l);
  return () => void openRunListeners.delete(l);
}

/**
 * Sign: one wallet prompt per step, each introduced by ONE plain sentence,
 * with the gas check shown before the prompt. State is persisted per browser
 * (lib/inflight) so a closed tab can be resumed; a submitted transaction
 * keeps going on-chain either way and the page says so.
 *
 * In demo mode every step is SIMULATED (clearly labelled) — no wallet, no
 * network, nothing moves.
 */
export default function SignStep({
  calls,
  mode,
  flowKind,
  summary,
  owner,
  demoAccount,
  run,
  checkReceipt,
  onDone,
  doneTitle = "Your account",
  doneBody,
  offReason = null,
  paused = false,
  waiting = null,
}: {
  calls: PlannedCall[];
  mode: "demo" | "live";
  flowKind: InflightFlow["kind"];
  summary: string;
  owner: Address;
  demoAccount: Address;
  /** Executes the plan against the wallet; resolves with the account address (open) or null on stop. */
  run: (emit: Emit) => Promise<OpenResult>;
  /**
   * Next up 46: re-reads a sent transaction's receipt — the read-only "Check again" after an open whose result could not
   * be read. Never signs anything. Absent: the panel offers only "Go to Positions".
   */
  checkReceipt?: (hash: Hex) => Promise<{ status: "success" | "reverted" }>;
  onDone?: (account: Address) => void;
  doneTitle?: string;
  doneBody?: string;
  /** Why signing is off, from the deployment read (Next up 15, `lib/signingOff.ts`); null = the generic sentence. */
  offReason?: SigningOff | null;
  /**
   * Review of Next up 152 (round four): the wallet is locked or disconnected on a mount that belongs to it — nothing is
   * prompted, simulated or released until the same wallet is back.
   */
  paused?: boolean;
  /** Round five: a live read the plan depends on is not back yet (after a reconnect) — Start waits, with this sentence. */
  waiting?: string | null;
}) {
  const { mode: uiMode } = useMode();
  const [states, setStates] = useState<Record<number, StepState>>(() => Object.fromEntries(calls.map((c) => [c.step, c.required ? "todo" : "skipped"])));
  const [txs, setTxs] = useState<Record<number, Hex>>({});
  const [gas, setGas] = useState<Record<number, GasAssessment>>({});
  const [blocked, setBlocked] = useState<{ step: number; reason: string } | null>(null);
  const [quote, setQuote] = useState<QuotedSwap | null>(null);
  const [running, setRunning] = useState(false);
  const [account, setAccount] = useState<Address | null>(null);
  /** Next up 46: the open was sent but its result could not be read — the flow ends; nothing is signed again. */
  /** `account` null (Next up 152): shown after a reload — this page never learnt the account; Positions knows it. */
  const [unconfirmed, setUnconfirmed] = useState<{ step: number; hash: Hex; reason: string; account: Address | null; grantLeft: boolean } | null>(null);
  /** The re-read found the open reverted: nothing was opened, and starting again (a fresh page) is safe. */
  const [openReverted, setOpenReverted] = useState(false);
  /** Next up 152: the re-read after a reload found the open landed; the steps after it were never asked here. */
  const [openLanded, setOpenLanded] = useState(false);
  /** Next up 152: an open from this browser landed but its later steps never finished — shown in place of Start. */
  const [landedOpen, setLandedOpen] = useState<OpenSent | null>(null);
  /** `notFound`: the last re-read failed because the node has no receipt (not a 429 or a timeout) — Next up 152. */
  const [recheck, setRecheck] = useState<{ busy: boolean; note: string | null; notFound?: boolean }>({ busy: false, note: null });
  /** The open landed after an unconfirmed read: the done card says the keeper permission was not asked. */
  const [grantNotAsked, setGrantNotAsked] = useState(false);
  const [resumed, setResumed] = useState<InflightFlow | null>(null);
  const flowId = useRef<string>(`${flowKind}-${Date.now().toString(36)}`);
  /**
   * Review of Next up 152: once this page has started a flow, its own events own the panels — the after-reload read
   * never runs again on this mount (a wallet reconnect or flicker re-running the effect mid-flow must not swap the
   * in-session panel for the after-reload one, whose release is reload-only).
   */
  const startedHere = useRef(false);
  const openRunBusy = useSyncExternalStore(subscribeOpenRuns, () => openRunsInFlight > 0, () => false);
  /**
   * Next up 152: the unread-open panel for an open this wallet sent from this browser whose result this page never read
   * (after a reload, or refused in-session because another tab sent it) — Check again and, once the node says it has no
   * receipt, the releases. `account: null` marks it as not this page's own send.
   */
  function showUnreadOpen(sent: OpenSent) {
    const step = calls.find((c) => c.kind === "open")?.step ?? sent.step;
    setStates((st) => ({ ...st, [step]: "submitted" }));
    setTxs((t) => ({ ...t, [step]: sent.hash }));
    setUnconfirmed({ step, hash: sent.hash, grantLeft: false, account: null, reason: `An open from this browser was sent (transaction ${sent.hash}) and its result was never read on this page. Do not sign again. Check again, or check Positions; once sent, a transaction is mined or dropped whether or not this page is open.` });
  }
  const signable = mode === "demo" || planIsSignable(calls);
  /** Round four: only an OPEN waits on another open run in this tab; every other flow (a close, a revoke) never does. */
  const blockedByOtherOpen = flowKind === "open" && openRunBusy && !running;
  const finished = account !== null;
  const nextStep = calls.find((c) => c.required && states[c.step] !== "done" && states[c.step] !== "skipped");

  // The plan can change after mount (reduction 1: the Permit2 allowance read lands, or is re-read on a wallet
  // switch, and flips the approve's `required`). Steps that have not started follow it; started ones keep theirs.
  useEffect(() => {
    if (running) return;
    setStates((s) => {
      let changed = false;
      const n = { ...s };
      for (const c of calls) {
        const cur = s[c.step];
        const want: StepState = c.required ? "todo" : "skipped";
        if ((cur === undefined || cur === "todo" || cur === "skipped") && cur !== want) {
          n[c.step] = want;
          changed = true;
        }
      }
      return changed ? n : s;
    });
  }, [calls, running]);

  // Resume: a previous flow was interrupted (tab closed while signing / waiting).
  useEffect(() => {
    // A wallet switch remounts this component (/new keys it by wallet, review of Next up 152 round two), so nothing of the
    // previous wallet's flow or panels carries over and this read runs for the new wallet.
    if (mode !== "live" || startedHere.current) return;
    // Next up 152: an open this browser sent and never saw finish is shown first, in place of Start (runOpen refuses
    // anyway; the owner should see why before pressing anything).
    const sent = flowKind === "open" ? sentOpenOf(owner) : null;
    if (sent && !sent.landed) {
      showUnreadOpen(sent);
      return;
    }
    if (sent?.landed) setLandedOpen(sent);
    const prev = loadInflight();
    if (prev && !prev.completedAt && prev.kind === flowKind && prev.wallet.toLowerCase() === owner.toLowerCase() && isInterrupted(prev)) setResumed(prev);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- read once per wallet: a later plan change must not re-raise a panel the owner dismissed
  }, [mode, flowKind, owner]);

  // Persist every change while a live flow is in progress.
  const persist = useMemo(
    () => (st: Record<number, StepState>, tx: Record<number, Hex>, acct: Address | null) => {
      if (mode !== "live") return;
      saveInflight({
        id: flowId.current,
        kind: flowKind,
        wallet: owner,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        summary,
        steps: calls.map((c) => ({ step: c.step, kind: c.kind, title: c.title, state: st[c.step] ?? "todo", txHash: tx[c.step] })),
        account: acct ?? undefined,
        completedAt: acct ? new Date().toISOString() : undefined,
      });
    },
    [mode, flowKind, owner, summary, calls],
  );

  // Warn before the tab closes while a wallet prompt or confirmation is pending.
  useEffect(() => {
    if (!running) return;
    const h = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", h);
    return () => window.removeEventListener("beforeunload", h);
  }, [running]);

  const emit: Emit = (e: StepEvent) => {
    if (e.type === "gas") setGas((g) => ({ ...g, [e.step]: e.gas }));
    if (e.type === "quoted") setQuote(e.quote);
    if (e.type === "blocked") {
      setBlocked({ step: e.step, reason: e.reason });
      setStates((s) => ({ ...s, [e.step]: "todo" }));
    }
    if (e.type === "signing") setStates((s) => ({ ...s, [e.step]: "signing" }));
    if (e.type === "submitted") {
      setTxs((t) => ({ ...t, [e.step]: e.hash }));
      setStates((s) => {
        const n = { ...s, [e.step]: "submitted" as StepState };
        persist(n, { ...txs, [e.step]: e.hash }, null);
        return n;
      });
    }
    if (e.type === "skipped") {
      setStates((s) => {
        const n = { ...s, [e.step]: "skipped" as StepState };
        persist(n, txs, null);
        return n;
      });
    }
    if (e.type === "done") {
      setStates((s) => {
        const n = { ...s, [e.step]: "done" as StepState };
        persist(n, txs, null);
        return n;
      });
    }
    if (e.type === "failed") {
      setBlocked({ step: e.step, reason: e.error });
      setStates((s) => ({ ...s, [e.step]: "failed" }));
    }
    if (e.type === "unconfirmed") setUnconfirmed((u) => ({ step: e.step, hash: e.hash, reason: e.reason, grantLeft: e.grantLeft, account: u?.account ?? ("0x" as Address) }));
  };

  /** Next up 46: read the sent open's receipt again — the "resume from the receipt", never the Permit2 step. */
  async function checkAgain() {
    if (!unconfirmed || !checkReceipt) return;
    setRecheck({ busy: true, note: null });
    try {
      const r = await checkReceipt(unconfirmed.hash);
      if (r.status === "success" && !unconfirmed.account) {
        // Next up 152: after a reload — the open landed; the steps after it were never asked on this page.
        setStates((s) => ({ ...s, [unconfirmed.step]: "done" }));
        setOpenLanded(true);
        clearOpenSent(owner, unconfirmed.hash);
        clearInflight();
        setRecheck({ busy: false, note: "Your open landed. Go to Positions to see it. The steps after it were not asked on this page: grant the keeper permission from the dashboard if Positions says it is missing." });
      } else if (r.status === "success" && unconfirmed.account) {
        const n = { ...states, [unconfirmed.step]: "done" as StepState };
        setStates(n);
        setAccount(unconfirmed.account);
        setGrantNotAsked(unconfirmed.grantLeft);
        persist(n, txs, unconfirmed.account);
        clearInflight();
        clearOpenSent(owner, unconfirmed.hash); // Next up 152: resolved — the open landed and the page says the keeper permission was not asked
        onDone?.(unconfirmed.account);
        setRecheck({ busy: false, note: null });
      } else {
        setStates((s) => ({ ...s, [unconfirmed.step]: "failed" }));
        setOpenReverted(true);
        clearInflight(); // nothing is in flight any more: a reload must not warn about this open
        clearOpenSent(owner, unconfirmed.hash);
        setRecheck({ busy: false, note: "The transaction was mined but reverted, so nothing was opened (the network fee was spent). Starting again from the beginning is safe." });
      }
    } catch (e) {
      setRecheck({ busy: false, notFound: isReceiptNotFound(e), note: `Still could not read the result (${(e as Error).message?.split("\n")[0] ?? String(e)}). Do not sign again; check Positions, or try this again in a minute.` });
    }
  }

  async function start() {
    setRunning(true);
    setBlocked(null);
    setResumed(null);
    startedHere.current = true;
    const countsAsOpenRun = mode === "live" && flowKind === "open";
    if (countsAsOpenRun) addOpenRun(1);
    try {
      if (mode === "demo") {
        for (const c of calls) {
          if (!c.required) continue;
          setStates((s) => ({ ...s, [c.step]: "signing" }));
          await new Promise((r) => setTimeout(r, 450));
          setStates((s) => ({ ...s, [c.step]: "done" }));
        }
        setAccount(demoAccount);
        onDone?.(demoAccount);
        return;
      }
      const res = await run(emit);
      if (res?.unconfirmed) {
        // Sent, result unread: the flow is NOT complete — the inflight record keeps the open's hash, so a reload shows
        // "check Positions before signing again" — and nothing here offers to sign again.
        setUnconfirmed((u) => (u ? { ...u, account: res.account } : { step: res.unconfirmed!.step, hash: res.unconfirmed!.hash, reason: "", grantLeft: false, account: res.account }));
      } else if (!res && flowKind === "open") {
        // Review of Next up 152: runOpen refused because an earlier open of this wallet landed and its later steps never
        // finished — show the landed panel its words point to (its release is the owner saying they checked).
        const g = sentOpenOf(owner);
        if (g?.landed) setLandedOpen(g);
        else if (g) showUnreadOpen(g); // round two: the refusal's "Check it again on this page" has its panel
      } else if (res) {
        setAccount(res.account);
        persist({ ...states }, txs, res.account);
        clearInflight();
        onDone?.(res.account);
      }
    } catch (e) {
      setBlocked({ step: nextStep?.step ?? 0, reason: (e as Error).message ?? String(e) });
    } finally {
      if (countsAsOpenRun) addOpenRun(-1);
      setRunning(false);
    }
  }

  return (
    <div className="space-y-5" data-testid="sign">
      <div>
        <h2 className="text-[19px]">Sign</h2>
        <p className="mt-1 text-[13.5px] text-oil-ink2">
          {mode === "demo" ? "Demo mode: the steps below are simulated. Nothing moves." : "Your wallet opens once per step, in this order. You can stop at any point."}
        </p>
        {paused && (
          <p className="note note-warn mt-2" role="status" data-testid="sign-paused">
            Your wallet is locked or disconnected. Reconnect the same wallet to go on; a transaction already sent is mined or dropped whether or not your wallet is connected.
          </p>
        )}
        {waiting && !paused && !running && (
          <p className="note mt-2" role="status" data-testid="sign-waiting">
            {waiting}
          </p>
        )}
        {blockedByOtherOpen && !paused && (
          <p className="note note-warn mt-2" role="status" data-testid="sign-other-open">
            An open started on this page is still waiting for your wallet or the network. Finish or reject it in your wallet first.
          </p>
        )}
      </div>

      {resumed && (
        <div className="note note-warn" data-testid="resume-banner" role="status">
          <b className="text-oil-ink">You closed this page mid-way last time.</b> A submitted transaction keeps going on-chain. Here is where it got to:
          <ul className="mt-1.5 list-disc pl-5">
            {resumed.steps.map((s) => (
              <li key={s.step}>
                {s.title}: {s.state}
                {s.txHash && (
                  <>
                    {" · "}
                    <a className="text-status-info" href={`${BASE_CHAIN.explorerUrl}/tx/${s.txHash}`} target="_blank" rel="noreferrer">
                      view transaction {shortAddress(s.txHash)} ↗
                    </a>
                  </>
                )}
              </li>
            ))}
          </ul>
          <p className="mt-1.5">Check Positions before signing again, so you do not open it twice.</p>
          <button className="btn-quiet mt-1 text-[12.5px]" onClick={() => { clearInflight(); setResumed(null); }}>
            Dismiss
          </button>
        </div>
      )}

      <ol className="space-y-3">
        {calls.map((c) => {
          const st = states[c.step];
          const isNext = nextStep?.step === c.step;
          const g = gas[c.step];
          return (
            <li key={c.step} className={`card px-4 py-3.5 ${st === "skipped" ? "opacity-55" : ""} ${isNext && !finished ? "sign-next border-brass/50" : ""}`} data-testid={`sign-step-${c.kind}`} data-state={st}>
              <div className="flex items-start gap-3">
                <span
                  className={`mt-0.5 grid h-7 w-7 flex-none place-items-center rounded-full border-2 text-[12px] font-bold ${
                    st === "done" ? "sign-done border-status-good bg-status-good/15 text-status-good" : st === "signing" || st === "submitted" ? "sign-busy border-status-info/30 text-status-info" : st === "failed" ? "border-status-crit text-status-crit" : "border-oil-line text-oil-ink3"
                  }`}
                >
                  {st === "done" ? "✓" : st === "failed" ? "!" : c.step}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2 text-[14px] font-semibold">
                    {c.title}
                    <Chip kind="mute">{c.wallet === "signature" ? "signature · free" : "transaction · network fee"}</Chip>
                    {st === "skipped" && <Chip kind="mute">not needed</Chip>}
                    {st === "signing" && <Chip kind="info">{mode === "demo" ? "simulating" : "check your wallet"}</Chip>}
                    {st === "submitted" && unconfirmed?.step === c.step && <Chip kind="warn">sent — result not read</Chip>}
                    {st === "submitted" && unconfirmed?.step !== c.step && <Chip kind="info">submitted — waiting for confirmation</Chip>}
                    {st === "done" && <Chip kind="good">{mode === "demo" ? "simulated" : "confirmed"}</Chip>}
                  </div>
                  <p className="mt-1 text-[13.5px] leading-relaxed text-oil-ink" data-testid={`plain-${c.kind}`}>
                    {c.plain}
                  </p>
                  {g && (
                    <p className={`num mt-1 text-[12.5px] ${g.ok ? "text-oil-ink3" : "text-status-warn"}`} data-testid={`gas-${c.kind}`}>
                      {g.plain}
                    </p>
                  )}
                  {quote && c.kind === "unwind" && (
                    <p className="num mt-1 text-[12.5px] text-oil-ink3" data-testid="swap-floor">
                      Priced at {Number(quote.quotedOut) / 1e6} USDC per {quote.tokenSymbol}; refused below{" "}
                      <b className="text-oil-ink">{(Number(quote.minOutForQuotedIn) / 1e6).toFixed(2)} USDC per {quote.tokenSymbol}</b>, a floor read from the swap contract.
                    </p>
                  )}
                  {txs[c.step] && (
                    <a className="mt-1 inline-block text-[12.5px] text-status-info" href={`${BASE_CHAIN.explorerUrl}/tx/${txs[c.step]}`} target="_blank" rel="noreferrer">
                      view transaction {shortAddress(txs[c.step])} on Basescan ↗
                    </a>
                  )}
                  {uiMode === "advanced" && (
                    <details className="mt-1.5 text-[12px] text-oil-ink3">
                      <summary className="chev cursor-pointer">Technical detail</summary>
                      <div className="mono mt-1">
                        {c.toLabel} · {c.functionName}
                      </div>
                      <dl className="mono mt-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
                        {c.args.map((a) => (
                          <div key={a.name} className="contents">
                            <dt className="text-oil-ink3">{a.name}</dt>
                            <dd className="text-oil-ink2">{a.value}</dd>
                          </div>
                        ))}
                      </dl>
                      <p className="mt-1">{c.note}</p>
                    </details>
                  )}
                </div>
              </div>
            </li>
          );
        })}
      </ol>

      {blocked && (
        <div className="note note-crit" role="alert" data-testid="sign-blocked-reason">
          <b className="text-oil-ink">Stopped before step {blocked.step}.</b> {blocked.reason}
        </div>
      )}

      {!signable && !finished && !paused && (
        <div className="note note-warn" data-testid="sign-blocked" data-reason={offReason?.kind}>
          {offReason ? (
            <>
              {offReason.sentence}
              {uiMode === "advanced" && offReason.detail && (
                <span className="block mt-1 font-mono text-xs break-all" data-testid="sign-blocked-detail">
                  {offReason.detail}
                </span>
              )}
            </>
          ) : (
            <>
              Signing is off: either this site has no Oilskin contracts configured yet, or the chain&apos;s answers did not match the
              addresses this site has on record, and nothing is signed against an address the chain chose (NEXT_PUBLIC_OILSKIN_FACTORY,
              _ROUTER, _REGISTRY, _LP_VENUE, _SWAP_ADAPTER, _LP_VENUE_DIRECT).
            </>
          )}
        </div>
      )}

      {unconfirmed && !finished ? (
        <div className="card note-warn p-5" role="alert" data-testid="sign-unconfirmed">
          <div className="font-semibold">
            {openReverted ? "The open did not happen — nothing was opened." : openLanded ? "Your open landed." : "Your open was sent — its result could not be read. Do not sign again."}
          </div>
          {!openReverted && !openLanded && <p className="mt-1 text-[13.5px] text-oil-ink2">{unconfirmed.reason}</p>}
          <a className="mt-1 inline-block text-[12.5px] text-status-info" href={`${BASE_CHAIN.explorerUrl}/tx/${unconfirmed.hash}`} target="_blank" rel="noreferrer">
            See the transaction
          </a>
          {recheck.note && <p className="mt-2 text-[13.5px]" data-testid="sign-recheck-note">{recheck.note}</p>}
          <div className="mt-4 flex flex-wrap gap-2">
            {openReverted && (
              <a className="btn-brass" href="/new" data-testid="sign-start-fresh">
                Start again
              </a>
            )}
            {checkReceipt && !openReverted && !openLanded && (
              <button className="btn-brass" onClick={checkAgain} disabled={recheck.busy || paused} data-testid="sign-check-again">
                {recheck.busy ? "Reading…" : "Check again"}
              </button>
            )}
            <Link href="/dashboard" className="btn-ghost">
              Go to Positions
            </Link>
          </div>
          {/* Next up 152: a hash the wallet dropped or replaced before a reload never gets a receipt, and this page cannot
              learn of the replacement. Only after a reload (the in-session panel never offers this, Next up 46) and only
              when the node itself answered "no receipt" — never after a 429 or a timeout — may the owner, having checked
              Positions and the transaction link, forget it; that leads to a fresh page. A still-pending open reads the
              same, so the words say to check the link says dropped or replaced, not pending. */}
          {unconfirmed.account === null && recheck.notFound && !recheck.busy && !openReverted && !openLanded && !paused && (
            <div className="mt-3 text-[12.5px] text-oil-ink3" data-testid="sign-forget-note">
              <p>
                A sped-up open lands under a new transaction, so this one is never found. If the transaction link says it was replaced (sped up) — not pending — and Positions shows this position, it landed.{" "}
                <a className="btn-quiet text-[12.5px]" href="/dashboard" data-testid="sign-open-seen" onClick={() => clearOpenSent(owner, unconfirmed.hash)}>
                  Positions shows it — go there
                </a>
              </p>
              <p className="mt-1">
                If Positions does not show it and the transaction link says it was dropped, or replaced by a cancel — not pending — it never ran.{" "}
                <a className="btn-quiet text-[12.5px]" href="/new" data-testid="sign-forget-open" onClick={() => clearOpenSent(owner, unconfirmed.hash)}>
                  Positions does not show it — forget this open and start on a fresh page
                </a>
              </p>
            </div>
          )}
        </div>
      ) : landedOpen && !finished ? (
        <div className="card note-warn p-5" role="alert" data-testid="sign-open-landed">
          <div className="font-semibold">Your last open from this browser landed, but the steps after it did not finish.</div>
          <p className="mt-1 text-[13.5px] text-oil-ink2">
            Check Positions before opening another, so you do not open it twice. If Positions says the keeper permission is missing, grant it from the dashboard.
          </p>
          <a className="mt-1 inline-block text-[12.5px] text-status-info" href={`${BASE_CHAIN.explorerUrl}/tx/${landedOpen.hash}`} target="_blank" rel="noreferrer">
            See the transaction
          </a>
          <div className="mt-4 flex flex-wrap gap-2">
            <Link href="/dashboard" className="btn-brass">
              Go to Positions
            </Link>
            {!paused && (
              <button className="btn-ghost" data-testid="sign-open-landed-dismiss" onClick={() => { clearOpenSent(owner, landedOpen.hash); setLandedOpen(null); }}>
                I have checked — open another
              </button>
            )}
          </div>
        </div>
      ) : !finished ? (
        <div className="flex flex-wrap items-center gap-3">
          <button className="btn-brass btn-lg" onClick={start} disabled={running || blockedByOtherOpen || paused || !!waiting || !signable} data-testid="sign-run">
            {running ? (mode === "demo" ? "Simulating…" : "Follow the prompts in your wallet…") : mode === "demo" ? "Simulate signing (demo)" : blocked ? "Try again from where it stopped" : `Start — step 1 of ${calls.filter((c) => c.required).length}`}
          </button>
          {mode === "demo" && <span className="text-[12.5px] text-oil-ink3">Nothing is sent anywhere.</span>}
        </div>
      ) : (
        <div className="card p-5" data-testid="sign-done">
          <div className="flex flex-wrap items-center gap-2">
            <Chip kind="good">{mode === "demo" ? "Simulated" : "Done"}</Chip>
            <h3 className="text-[15px]">{doneTitle}</h3>
          </div>
          <p className="mt-2 text-[13.5px] text-oil-ink2">
            {doneBody ?? `Your Oilskin account${mode === "demo" ? " (demo address)" : ""}. Only your wallet can act from it; the keeper only within the permission you grant.`}
          </p>
          {grantNotAsked && (
            <p className="mt-2 text-[13.5px]" data-testid="sign-grant-not-asked">
              The keeper permission was not asked after this open. Grant it from the dashboard so the keeper can protect this position.
            </p>
          )}
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <span className="text-[12.5px] text-oil-ink3">Account</span>
            <code className="mono rounded-lg border border-oil-line bg-oil-bg2 px-3 py-2 text-brass" data-testid="account-address">
              {account}
            </code>
          </div>
          <div className="mt-4 flex gap-2">
            <Link href="/dashboard" className="btn-brass">
              Go to Positions
            </Link>
            {mode === "live" && account && (
              <a className="btn-ghost" href={`${BASE_CHAIN.explorerUrl}/address/${account}`} target="_blank" rel="noreferrer">
                View on Basescan ↗
              </a>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
