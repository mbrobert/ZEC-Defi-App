/**
 * In-flight signing state, persisted per browser so that closing the tab in
 * the middle of a multi-step flow loses nothing: on return the Sign page
 * shows which steps were done, the transaction links, and what is still
 * pending. A submitted transaction keeps going on-chain whether or not the
 * tab is open — the page says so in plain words.
 *
 * localStorage only (per-viewer convenience); every read/write is guarded.
 */

export type InflightStepState = "todo" | "signing" | "submitted" | "done" | "failed" | "skipped";

export interface InflightStep {
  step: number;
  kind: string;
  title: string;
  state: InflightStepState;
  txHash?: `0x${string}`;
  error?: string;
}

export interface InflightFlow {
  id: string;
  kind: "open" | "unwind" | "claim" | "grant" | "revoke" | "spot" | "hold-close" | "keeper-asset";
  wallet: string;
  createdAt: string;
  updatedAt: string;
  summary: string;
  steps: InflightStep[];
  account?: string;
  /** Set once every required step is done. */
  completedAt?: string;
}

const KEY = "oilskin.inflight";

export function loadInflight(): InflightFlow | null {
  try {
    const raw = window.localStorage.getItem(KEY);
    if (!raw) return null;
    const f = JSON.parse(raw) as InflightFlow;
    return f && Array.isArray(f.steps) ? f : null;
  } catch {
    return null;
  }
}

export function saveInflight(flow: InflightFlow): void {
  try {
    window.localStorage.setItem(KEY, JSON.stringify({ ...flow, updatedAt: new Date().toISOString() }));
  } catch {
    /* ignore */
  }
}

export function clearInflight(): void {
  try {
    window.localStorage.removeItem(KEY);
  } catch {
    /* ignore */
  }
}

/** True when a flow has a step that was sent to the wallet but never resolved (tab closed mid-prompt or mid-confirmation). */
export function isInterrupted(flow: InflightFlow | null): boolean {
  if (!flow || flow.completedAt) return false;
  return flow.steps.some((s) => s.state === "signing" || s.state === "submitted");
}

export function nextPendingStep(flow: InflightFlow): InflightStep | undefined {
  return flow.steps.find((s) => s.state === "todo" || s.state === "signing" || s.state === "submitted" || s.state === "failed");
}

/**
 * Next up 152: the open guard — an open this browser broadcast and has not seen finish. Its own key, written and cleared
 * by `runOpen` itself (never by React updaters, and never by a dashboard flow, which writes `oilskin.inflight`): while it
 * names this wallet, `runOpen` refuses before any prompt, so a reload cannot turn "do not sign again" into a second
 * permit and a second open of the same size. `landed` = the open's receipt read success but the steps after it did not
 * finish. Read only to refuse: a tampered record can stop an open, never change what is signed; an unreadable or
 * malformed one is no guard (the exposure before this item, never worse).
 */
/** One record per wallet (review of Next up 152: one shared key let another wallet's open overwrite or clear it). */
const OPEN_KEY_PREFIX = "oilskin.openSent:";
const openKey = (wallet: string) => OPEN_KEY_PREFIX + wallet.toLowerCase();

export interface OpenSent {
  step: number;
  hash: `0x${string}`;
  landed: boolean;
}

function readOpenSent(wallet: string): OpenSent | null {
  try {
    const raw = window.localStorage.getItem(openKey(wallet));
    if (!raw) return null;
    const r = JSON.parse(raw) as Record<string, unknown>;
    if (!r || typeof r.step !== "number" || typeof r.landed !== "boolean") return null;
    if (typeof r.hash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(r.hash)) return null;
    return { step: r.step, hash: r.hash as `0x${string}`, landed: r.landed };
  } catch {
    return null;
  }
}

function writeOpenSent(wallet: string, r: OpenSent): void {
  try {
    window.localStorage.setItem(openKey(wallet), JSON.stringify(r));
  } catch {
    /* ignore */
  }
}

/** The open was broadcast (its hash is known); its result is not read yet. */
export function markOpenSent(wallet: string, step: number, hash: `0x${string}`): void {
  writeOpenSent(wallet, { step, hash, landed: false });
}

/** The open `hash` read success; the steps after it (the keeper's allow, the grant) have not finished. */
export function markOpenLanded(wallet: string, hash: `0x${string}`): void {
  const r = readOpenSent(wallet);
  if (r && r.hash.toLowerCase() === hash.toLowerCase()) writeOpenSent(wallet, { ...r, landed: true });
}

/**
 * Forget this wallet's guard. With `hash`, only a record of that open: a flow ending in one tab never clears the guard
 * another tab wrote for its own open (review of Next up 152).
 */
export function clearOpenSent(wallet: string, hash?: `0x${string}`): void {
  try {
    if (hash) {
      const r = readOpenSent(wallet);
      if (r && r.hash.toLowerCase() !== hash.toLowerCase()) return;
    }
    window.localStorage.removeItem(openKey(wallet));
  } catch {
    /* ignore */
  }
}

/** The guard for this wallet (case-insensitive), or null. */
export function sentOpenOf(wallet: string): OpenSent | null {
  return readOpenSent(wallet);
}
