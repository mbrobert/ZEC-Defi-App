"use client";

import type { OpenStep } from "@/lib/solana/plan";
import type { OpenProgress, SolanaEmit, SolanaStepEvent } from "@/lib/solana/execute";
import { explorerTx } from "@/lib/solana/env";
import { SOLANA_FARM_SETUP } from "@/lib/solana/copy";
import Chip from "@/components/Chip";
import SolanaWalletButton from "@/components/solana/SolanaWalletButton";

import { applySignEvent, progressOf as progressFrom, signSentAny, type SignState, type StepState } from "@/lib/solana/signState";

// The sign state and its reducer live in lib (Next up 29), so the resume's inputs are tested without a page.
export { EMPTY_SIGN, signSentAny, type SignState } from "@/lib/solana/signState";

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
  const { states, setup, frozen, running, finished, problem } = sign;
  // An attempt that sent nothing (declined in the wallet, refused before any prompt) leaves the next one a fresh
  // start; once something was sent, the list is frozen and the next attempt resumes.
  const sentAny = signSentAny(sign);
  const shown = sentAny && frozen ? frozen : steps;
  const emit: SolanaEmit = (e: SolanaStepEvent) => onSign((x) => applySignEvent(x, e));
  const progressOf = (list: OpenStep[]): OpenProgress => progressFrom(sign, list);
  const landedCount = shown.filter((_, i) => states[i]?.state === "done").length;
  const firstOpen = shown.findIndex((_, i) => states[i]?.state !== "done");
  const start = async () => {
    if (running) return;
    const list = sentAny && frozen ? frozen : steps;
    const progress = sentAny ? progressOf(list) : {};
    // a setup line belongs to the attempt that sent it: the next attempt reads the farms again and says its own
    onSign((x) => ({ ...x, states: sentAny ? x.states : {}, setup: {}, frozen: list, running: true, problem: null }));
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
              {setup[i] && <SetupLine line={setup[i]!} mode={mode} />}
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

/** The farm-state init sent before a step (Next up 29): its own chip, signature and error, apart from the step's. */
function SetupLine({ line, mode }: { line: StepState; mode: "demo" | "live" }) {
  const already = line.state === "done" && line.already === true;
  return (
    <div className="mt-2 border-t border-oil-line pt-2 text-[12.5px]" data-testid="sol-step-setup" data-state={line.state}>
      <div className="flex items-center justify-between gap-2">
        <span className="text-oil-ink2">{SOLANA_FARM_SETUP.title}</span>
        <Chip kind={line.state === "done" ? "good" : line.state === "failed" ? "crit" : "info"}>{mode === "demo" ? "simulated" : line.state}</Chip>
      </div>
      {already && <p className="mt-1 text-oil-ink3">{SOLANA_FARM_SETUP.already}</p>}
      {line.signature && (
        <p className="mt-1">
          <a className="underline" href={explorerTx(line.signature)} target="_blank" rel="noreferrer">
            {line.signature.slice(0, 12)}… on the explorer
          </a>
        </p>
      )}
      {line.error && <p className="mt-1 text-oil-crit">{line.error}</p>}
    </div>
  );
}
