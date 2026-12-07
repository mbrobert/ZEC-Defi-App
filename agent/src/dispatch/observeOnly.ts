import type { Logger } from "../log.js";
import { eventNow, type Notifier } from "../notify/notifier.js";
import type { DispatchRecord } from "../store/keeperStore.js";
import type { DispatchIntent, DispatchResult, Dispatcher } from "./types.js";

/** The prefix of every on-chain refusal an observe-only process gives (stored as `permanent: <reason>`). */
export const OBSERVE_ONLY_REFUSAL = "observe-only mode";
/** K-8 (Next up 49, the perps twin's port): a SENT record an observe-only process re-confirmed — left for a keeper. */
export const OBSERVE_ONLY_SENT_NOTE = "observe-only process: left SENT for a keeper-mode process to confirm";
/** A record a keeper-mode process sent (or may have): waiting, never permanent. Must NOT start with OBSERVE_ONLY_REFUSAL. */
export const OBSERVE_ONLY_LEFT_FOR_KEEPER =
  "observe-only process: a keeper-mode send of this record may already be out — left for a keeper-mode process to confirm or replay";

/**
 * A rung whose last record an observe-only process refused (K-8, Next up 49): nothing was sent, so a process that
 * holds a key may re-arm it once the account is still below the rung. Only the observe-only dispatcher's own fixed
 * reasons qualify (`permanent: observe-only mode…`, at the start), and never in an observe-only process itself — it
 * would re-fire its own refusal every tick.
 */
export function refusedByObserveOnly(last: Pick<DispatchRecord, "status" | "error">, mode: Dispatcher["mode"]): boolean {
  if (mode === "observe-only") return false;
  if (last.status !== "REFUSED" && last.status !== "ABANDONED") return false;
  return (last.error ?? "").startsWith(`permanent: ${OBSERVE_ONLY_REFUSAL}`);
}

/**
 * A refusal that is the keeper PROCESS's own configuration — it holds no key — never the owner's grant. The fix is the
 * operator's (restart with the key); the owner has nothing to re-grant. Matches the observe-only dispatchers' fixed
 * reasons on every chain, stored (`permanent: observe-only mode…`) or raw.
 */
export function observeOnlyRefusal(reason: string | undefined): boolean {
  return (reason ?? "").replace(/^permanent:\s*/, "").startsWith(OBSERVE_ONLY_REFUSAL);
}

/**
 * The plain-words page for an observe-only refusal: names the reason (observe-only mode, no key) and the operator's
 * fix, and says outright that it is not the owner's grant — the two send a person to different places.
 */
export function observeOnlyRefusalPage(key: string, reason: string, keyEnv: string): string {
  const why = (reason ?? "").replace(/^permanent:\s*/, "").replace(`${OBSERVE_ONLY_REFUSAL}: `, "");
  return `dispatch ${key}: this keeper process is running observe-only (${why}) — that is the keeper's own configuration, not the owner's grant. Restart the keeper with ${keyEnv} so it can protect this account; a keeper re-arms the refused rung.`;
}

/**
 * Dispatcher used when no KEEPER_PRIVATE_KEY is configured: the ladder still
 * runs and every firing is recorded with its idempotency key, but nothing is
 * sent. A record a keeper-mode process already sent (or may have) is left for a keeper-mode process — SENT stays SENT
 * and nothing is judged or refused (K-8, Next up 49, as on perps). `notify` rungs are DELIVERED through the notifier — and are only
 * reported NOTIFIED when a PERSON-FACING channel accepted them (LOGGED_ONLY
 * when only the keeper's own log/store did — audit wave 2, N-MED-1); every
 * on-chain action is REFUSED so the record and the escalation are visible.
 */
export class ObserveOnlyDispatcher implements Dispatcher {
  readonly mode = "observe-only" as const;
  constructor(
    private readonly log: Logger,
    private readonly notifier?: Notifier,
    private readonly now: () => Date = () => new Date()
  ) {}

  async dispatch({ record }: DispatchIntent): Promise<DispatchResult> {
    if (record.action === "notify") {
      let delivery: { personReached: boolean } = { personReached: false };
      try {
        delivery = (await this.notifier?.deliver(
          eventNow(
            {
              kind: "notify",
              severity: "warn",
              account: record.account,
              rung: record.rung,
              action: record.action,
              hf: record.hf,
              key: record.key,
              detail: { mode: "observe-only" },
            },
            this.now
          )
        )) ?? { personReached: false };
      } catch (e) {
        return { status: "FAILED", error: `notification not delivered: ${e instanceof Error ? e.message : String(e)}` };
      }
      if (!delivery.personReached) {
        this.log.warn("NOTIFY: health warning written to the keeper's own log/store only — nobody was told", { account: record.account, rung: record.rung, hf: record.hf, key: record.key });
        return { status: "LOGGED_ONLY", reason: "no person-facing channel accepted it (set NOTIFY_WEBHOOK_URL); the keeper's own log and store are not a notification" };
      }
      this.log.warn("NOTIFY: health warning", { account: record.account, rung: record.rung, hf: record.hf, key: record.key });
      return { status: "NOTIFIED" };
    }
    // A record a keeper-mode process already sent (or may have, a crash between the nonce and the SENT write): not
    // this process's to judge or refuse. Waiting, never permanent: the keeper's replay guard picks it up.
    if (record.sentNonce !== undefined || record.txHash !== undefined) return { status: "REFUSED", waiting: true, reason: OBSERVE_ONLY_LEFT_FOR_KEEPER };
    return { status: "REFUSED", permanent: true, reason: `${OBSERVE_ONLY_REFUSAL}: no keeper key configured` };
  }

  async confirm(record: DispatchRecord): Promise<DispatchResult> {
    // Reached only for a SENT record — sent by a keeper-mode process. It stays SENT for one to confirm.
    if (record.txHash === undefined) return { status: "REFUSED", waiting: true, reason: OBSERVE_ONLY_LEFT_FOR_KEEPER };
    return { status: "SENT", txHash: record.txHash as `0x${string}`, note: OBSERVE_ONLY_SENT_NOTE };
  }
}
