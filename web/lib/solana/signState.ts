/**
 * What the Solana open's sign step knows, and how each event changes it — pure, so the resume's inputs are tested
 * without a page (Next up 29; moved out of `components/solana/wizard/SolanaSignStep.tsx`).
 */
import type { OpenStep } from "./plan";
import type { OpenProgress, SolanaStepEvent } from "./execute";

export type SignStepPhase = "pending" | "signing" | "submitted" | "done" | "failed";
/** `already` (setup lines only): the init lost a race and the state exists anyway; any signature it was sent with is kept. */
export type StepState = { state: SignStepPhase; signature?: string; lastValidBlockHeight?: number; error?: string; refused?: true; already?: true };
/**
 * Everything the sign step knows about this open, held by the PAGE (fresh-eyes review of Next up 18): the step can
 * unmount and mount again (the page renders it only while it has a plan to show), and what landed must survive that.
 * `setup` (Next up 29): the line under a step for the farm-state init sent before it — shown, never part of `states`.
 */
export interface SignState {
  states: Record<number, StepState>;
  setup: Record<number, StepState>;
  frozen: OpenStep[] | null;
  running: boolean;
  finished: boolean;
  problem: string | null;
}
export const EMPTY_SIGN: SignState = { states: {}, setup: {}, frozen: null, running: false, finished: false, problem: null };

/**
 * Something was sent once a step has landed, carries a signature, or failed in a way that may have sent it (any
 * failure but a wallet refusal, RT-20261128-2); from then on the open resumes, never restarts. Steps only: a farm init
 * changes nothing a resume must skip, since every attempt reads the farms again at signing.
 */
export function signSentAny(s: SignState): boolean {
  return Object.values(s.states).some((x) => x.state === "done" || !!x.signature || (x.state === "failed" && !x.refused));
}

/** One event's change to a line (a step's, or the setup line under it). */
function next(prev: StepState | undefined, e: SolanaStepEvent): StepState {
  if (e.type === "signing") return { state: "signing" };
  if (e.type === "submitted") return { state: "submitted", signature: e.signature, lastValidBlockHeight: e.lastValidBlockHeight };
  if (e.type === "done") return { state: "done", signature: e.signature };
  // a refusal keeps the signature a sent line already had: it was sent, and the chain refused it. A send that threw
  // with no signature keeps the height until which it may still land (RT-20261128-2); a wallet refusal is marked so
  // the next attempt can sign it again at once.
  return {
    ...prev,
    state: "failed",
    error: e.error,
    ...(e.refused ? { refused: true as const } : {}),
    ...(!prev?.signature && e.lastValidBlockHeight !== undefined ? { lastValidBlockHeight: e.lastValidBlockHeight } : {}),
  };
}

/** The sign state after one event: a `setup` event writes only the setup line under its step. */
export function applySignEvent(s: SignState, e: SolanaStepEvent): SignState {
  if (e.setup) {
    const prev = s.setup[e.step];
    // a `done` with no signature is the re-read forgiving a lost race: the line keeps the transaction the owner signed
    // (and paid for), with its explorer link, and says it was set up by another
    const line = e.type === "done" && !e.signature ? { state: "done" as const, ...(prev?.signature ? { signature: prev.signature } : {}), already: true as const } : next(prev, e);
    return { ...s, setup: { ...s.setup, [e.step]: line } };
  }
  return { ...s, states: { ...s.states, [e.step]: next(s.states[e.step], e) } };
}

/** What each shown step left behind, for the next attempt to settle (`settleOpenProgress`). Read from `states` only. */
export function progressOf(s: SignState, list: OpenStep[]): OpenProgress {
  const p: OpenProgress = {};
  list.forEach((st, i) => {
    const x = s.states[i];
    if (!x) return;
    if (x.state === "done") p[st.id] = { state: "done", signature: x.signature };
    else if (x.state === "submitted") p[st.id] = { state: "submitted", signature: x.signature, lastValidBlockHeight: x.lastValidBlockHeight };
    else if (x.state === "failed" && x.signature) p[st.id] = { state: "submitted", signature: x.signature, lastValidBlockHeight: x.lastValidBlockHeight };
    // a wallet refusal sent nothing: left out, so it is signed again; any other failure may have gone out (RT-20261128-2)
    else if (x.state === "failed" && !x.refused) p[st.id] = { state: "failed", lastValidBlockHeight: x.lastValidBlockHeight };
  });
  return p;
}
