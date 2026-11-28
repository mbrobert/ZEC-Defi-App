"use client";

import type { OpenStep } from "@/lib/solana/plan";
import type { OpenProgress, SolanaEmit, SolanaStepEvent } from "@/lib/solana/execute";
import { explorerTx } from "@/lib/solana/env";
import Chip from "@/components/Chip";
import SolanaWalletButton from "@/components/solana/SolanaWalletButton";

type State = "pending" | "signing" | "submitted" | "done" | "failed";
type StepState = { state: State; signature?: string; lastValidBlockHeight?: number; error?: string; refused?: true };
/**
 * Everything the sign step knows about this open, held by the PAGE (fresh-eyes review of Next up 18): the step can
 * unmount and mount again (the page renders it only while it has a plan to show), and what landed must survive that.
 */
export interface SignState {
  states: Record<number, StepState>;
  frozen: OpenStep[] | null;
  running: boolean;
  finished: boolean;
  problem: string | null;
}
export const EMPTY_SIGN: SignState = { states: {}, frozen: null, running: false, finished: false, problem: null };
/**
 * Something was sent once a step has landed, carries a signature, or failed in a way that may have sent it (any
 * failure but a wallet refusal, RT-20261128-2); from then on the open resumes, never restarts.
 */
export function signSentAny(s: SignState): boolean {
  return Object.values(s.states).some((x) => x.state === "done" || !!x.signature || (x.state === "failed" && !x.refused));
}

/**
 * Step 5: one wallet prompt per step, each introduced by one sentence. In demo mode nothing runs and the page says
 * what would be signed; a Solana wallet button offers the live path.
 *
 * A failed attempt never starts again from the top (Next up 18): what each step left behind — landed, sent with its
 * fate unknown, or refused — is handed to the next attempt, which settles the unknown ones on chain and continues
 * from the first step that did not land. The list shown is frozen at the first Sign, so a position re-read between
 * attempts cannot rewrite what is on screen.
 */
export default function SolanaSignStep({ steps, afterwards = [], mode, run, onDone, onSettled, riskLine, sign, onSign }: { riskLine: string; steps: OpenStep[]; afterwards?: { id: string; title: string; sentence: string }[]; mode: "demo" | "live"; run: (emit: SolanaEmit, progress: OpenProgress) => Promise<string[]>; onDone?: () => void; onSettled?: () => void; sign: SignState; onSign: (f: (s: SignState) => SignState) => void }) {
  const { states, frozen, running, finished, problem } = sign;
  // An attempt that sent nothing (declined in the wallet, refused before any prompt) leaves the next one a fresh
  // start; once something was sent, the list is frozen and the next attempt resumes.
  const sentAny = signSentAny(sign);
  const shown = sentAny && frozen ? frozen : steps;
  const setStates = (f: (s: Record<number, StepState>) => Record<number, StepState>) => onSign((x) => ({ ...x, states: f(x.states) }));
  const emit: SolanaEmit = (e: SolanaStepEvent) => {
    setStates((s) => ({
      ...s,
      [e.step]:
        e.type === "signing" ? { state: "signing" }
        : e.type === "submitted" ? { state: "submitted", signature: e.signature, lastValidBlockHeight: e.lastValidBlockHeight }
        : e.type === "done" ? { state: "done", signature: e.signature }
        // a refusal keeps the signature a sent step already had: it was sent, and the chain refused it. A send that
        // threw with no signature keeps the height until which it may still land (RT-20261128-2); a wallet refusal
        // is marked so the next attempt can sign it again at once.
        : {
            ...s[e.step],
            state: "failed",
            error: e.error,
            ...(e.refused ? { refused: true as const } : {}),
            ...(!s[e.step]?.signature && e.lastValidBlockHeight !== undefined ? { lastValidBlockHeight: e.lastValidBlockHeight } : {}),
          },
    }));
  };
  const progressOf = (list: OpenStep[]): OpenProgress => {
    const p: OpenProgress = {};
    list.forEach((st, i) => {
      const x = states[i];
      if (!x) return;
      if (x.state === "done") p[st.id] = { state: "done", signature: x.signature };
      else if (x.state === "submitted") p[st.id] = { state: "submitted", signature: x.signature, lastValidBlockHeight: x.lastValidBlockHeight };
      else if (x.state === "failed" && x.signature) p[st.id] = { state: "submitted", signature: x.signature, lastValidBlockHeight: x.lastValidBlockHeight };
      // a wallet refusal sent nothing: left out, so it is signed again; any other failure may have gone out (RT-20261128-2)
      else if (x.state === "failed" && !x.refused) p[st.id] = { state: "failed", lastValidBlockHeight: x.lastValidBlockHeight };
    });
    return p;
  };
  const landedCount = shown.filter((_, i) => states[i]?.state === "done").length;
  const firstOpen = shown.findIndex((_, i) => states[i]?.state !== "done");
  const start = async () => {
    if (running) return;
    const list = sentAny && frozen ? frozen : steps;
    const progress = sentAny ? progressOf(list) : {};
    onSign((x) => ({ ...x, states: sentAny ? x.states : {}, frozen: list, running: true, problem: null }));
    try {
      await run(emit, progress);
      onSign((x) => ({ ...x, finished: true }));
      onDone?.();
    } catch (e) {
      // the failing step already says why; a refusal before any prompt (a pending send, a moved position) is said here
      // a refusal that sends the owner back to the review is said there, by the page
      if (!(e instanceof Error && e.name === "SolanaReviewAgainError")) onSign((x) => ({ ...x, problem: e instanceof Error ? e.message : String(e) }));
    } finally {
      onSign((x) => ({ ...x, running: false }));
      onSettled?.();
    }
  };
  const label = finished ? "Done" : running ? "Waiting for your wallet…" : landedCount > 0 && firstOpen >= 0 ? `Continue from step ${firstOpen + 1}` : Object.keys(states).length > 0 ? "Try again" : `Sign ${shown.length} transaction${shown.length === 1 ? "" : "s"}`;
  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-[19px]">Sign</h2>
        <p className="mt-1 text-[13.5px] text-oil-ink2">{mode === "live" ? "One wallet prompt per step." : "Demo mode: nothing is signed and nothing moves."}</p>
      </div>
      <ol className="space-y-2">
        {shown.map((s, i) => {
          const st = states[i]?.state ?? "pending";
          return (
            <li key={s.id} className="card p-3" data-testid={`sol-step-${s.id}`} data-state={st}>
              <div className="flex items-center justify-between gap-2">
                <div className="text-[14px] font-semibold">
                  <span className="num text-oil-ink3">{i + 1}.</span> {s.title}
                </div>
                <Chip kind={st === "done" ? "good" : st === "failed" ? "crit" : st === "pending" ? "mute" : "info"}>{mode === "demo" ? "simulated" : st}</Chip>
              </div>
              {states[i]?.signature && (
                <p className="mt-1 text-[12px]">
                  <a className="underline" href={explorerTx(states[i]!.signature!)} target="_blank" rel="noreferrer">
                    {states[i]!.signature!.slice(0, 12)}… on the explorer
                  </a>
                </p>
              )}
              {states[i]?.error && <p className="mt-1 text-[13px] text-oil-crit">{states[i]!.error}</p>}
            </li>
          );
        })}
      </ol>
      {afterwards.length > 0 && (
        <div data-testid="sol-afterwards">
          <div className="text-[14px] font-semibold">Then, the crossing — not signable in this build</div>
          <ol className="mt-2 space-y-2">
            {afterwards.map((a, i) => (
              <li key={a.id} className="card p-3" data-testid={`sol-after-${a.id}`}>
                <div className="flex items-center justify-between gap-2">
                  <div className="text-[13.5px] font-semibold"><span className="num text-oil-ink3">{shown.length + i + 1}.</span> {a.title}</div>
                  <Chip kind="mute">not in this build</Chip>
                </div>
              </li>
            ))}
          </ol>
        </div>
      )}
      {landedCount > 0 && !finished && !running && (
        <p className="text-[13.5px]" data-testid="sol-sign-resume">
          {landedCount === 1 ? "Step 1 went through" : `Steps 1–${landedCount} went through`} and stay{landedCount === 1 ? "s" : ""} done. Continuing signs only what is left; nothing that went through is sent again.
        </p>
      )}
      {problem && <p className="text-[13px] text-oil-crit" data-testid="sol-sign-problem">{problem}</p>}
      <p className="text-[13.5px]" data-testid="sol-sign-risk">{riskLine}</p>
      {mode === "live" ? (
        <button type="button" className="btn btn-brass btn-lg" onClick={start} disabled={running || finished} data-testid="sol-sign">
          {label}
        </button>
      ) : (
        <div className="flex flex-wrap items-center gap-3">
          <SolanaWalletButton />
          <span className="text-[12.5px] text-oil-ink3">Connect a Solana wallet to sign.</span>
        </div>
      )}
    </div>
  );
}
