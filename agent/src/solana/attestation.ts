/**
 * Circle's attestation service ("Iris") as the keeper uses it — step 3 of the five-step cross-chain rung
 * (`docs/SOLANA-ARCHITECTURE.md` §14.6; BUILD-PLAN D6 / Stream C).
 *
 * One job: given a Base burn we made, ask Circle whether its message is attested yet, and hand back only an
 * answer that IS that burn. Every judgement lives in `packages/shared` (`parseAttestationResponse`), which
 * decodes the raw message bytes itself — Circle null-fills `decodedMessage` for a non-EVM destination, and
 * Solana is one (`VERIFIED-SOLANA-FACTS.md` Addendum 4) — so this module is transport only: a bounded GET, a
 * JSON parse, and the classification of everything that can go wrong with the network rather than the message.
 *
 * Nothing here signs, and nothing here decides to deliver: `pending` and `not-found` are normal answers the
 * keeper waits on, `mismatch` is a refusal that must reach a person.
 */
import { CCTP_IRIS, attestationPathByNonce, attestationPathByTx, parseAttestationResponse, type CctpAttestationOutcome, type CctpBurnExpectation } from "@zyo/shared";
import type { Logger } from "../log.js";
import { AbortedError } from "../services/deadline.js";

/** A transport failure is not an answer about the message: the keeper retries it, it never blocks a rung. */
export type AttestationResult = CctpAttestationOutcome | { kind: "unavailable"; why: string };

export interface AttestationClientDeps {
  /** `CCTP_IRIS.mainnet` in production; `.testnet` only for a testnet rehearsal, which D35 does not plan (the first crossing is a few dollars on mainnet-beta ↔ Base after the audit (D35)). */
  baseUrl: string;
  deadlineMs: number;
  fetchImpl?: typeof fetch;
  log: Logger;
}

function errMsg(e: unknown): string {
  return e instanceof Error ? `${e.name}: ${e.message.split("\n")[0]}` : String(e);
}

export class CircleAttestationClient {
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly d: AttestationClientDeps) {
    this.fetchImpl = d.fetchImpl ?? fetch;
    try {
      const u = new URL(d.baseUrl);
      if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("not http(s)");
    } catch {
      throw new RangeError(`attestation base URL is not a URL: ${String(d.baseUrl)}`);
    }
  }

  /** The lookup by burn transaction — what the keeper has right after `confirmBurn`. */
  async byTx(sourceDomain: number, txHash: string, expect: CctpBurnExpectation, signal?: AbortSignal): Promise<AttestationResult> {
    return this.get(attestationPathByTx(sourceDomain, txHash), expect, signal);
  }

  /**
   * The lookup by nonce — the one that survives a re-org renaming the transaction. The keeper prefers it once
   * it has the nonce (it reads it off the burn's own `MessageSent`, not off Circle).
   */
  async byNonce(sourceDomain: number, nonce: string, expect: CctpBurnExpectation, signal?: AbortSignal): Promise<AttestationResult> {
    return this.get(attestationPathByNonce(sourceDomain, nonce), expect, signal);
  }

  /**
   * RT-20261126-29: ask Circle to sign a message again — `POST /v2/reattest/{nonce}` (Circle's API reference and technical
   * guide, read 2026-12-03, VERIFIED-SOLANA-FACTS Addendum 14): "If the burn expires, it must be re-signed", and the
   * endpoint revives an expired Fast burn "as long as the burn transaction still exists on the source blockchain". No
   * body, no key in the published spec. The answer is advisory: whatever Circle says, the crossing goes back to polling
   * the attestation by nonce, and only an attested message that is not expired is ever delivered.
   */
  async reattest(nonce: string, signal?: AbortSignal): Promise<{ ok: true; message?: string } | { ok: false; why: string }> {
    const path = `/v2/reattest/${encodeURIComponent(nonce)}`;
    const url = `${this.d.baseUrl.replace(/\/+$/, "")}${path}`;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(new Error(`attestation POST ${path}: deadline ${this.d.deadlineMs} ms`)), this.d.deadlineMs);
    const onAbort = () => ctl.abort(signal?.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      let res: Response;
      try {
        res = await this.fetchImpl(url, { method: "POST", signal: ctl.signal, headers: { accept: "application/json" } });
      } catch (e) {
        if (signal?.aborted) throw new AbortedError(`attestation POST ${path}`, signal.reason);
        return { ok: false, why: `attestation service unreachable: ${errMsg(e)}` };
      }
      let body: unknown = null;
      try {
        body = await res.json();
      } catch {
        if (signal?.aborted) throw new AbortedError(`POST ${path} body`, signal.reason);
      }
      const said = body && typeof body === "object" && typeof (body as { message?: unknown }).message === "string" ? (body as { message: string }).message.slice(0, 200) : undefined;
      if (!res.ok) return { ok: false, why: `attestation service answered ${res.status}${said ? `: ${said}` : ""}` };
      return { ok: true, message: said };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  private async get(path: string, expect: CctpBurnExpectation, signal?: AbortSignal): Promise<AttestationResult> {
    const url = `${this.d.baseUrl.replace(/\/+$/, "")}${path}`;
    // The deadline has to abort the REQUEST, not just stop waiting on it: a socket left open on every tick is
    // how a poller leaks. One controller carries both the timeout and the tick's own abort.
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(new Error(`attestation GET ${path}: deadline ${this.d.deadlineMs} ms`)), this.d.deadlineMs);
    const onAbort = () => ctl.abort(signal?.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    // The deadline and the tick's abort cover the BODY as well as the headers (red team 2026-11-21): a server
    // that sends headers and then trickles the body used to hold the read open past both.
    try {
    let res: Response;
    try {
      res = await this.fetchImpl(url, { signal: ctl.signal, headers: { accept: "application/json" } });
    } catch (e) {
      // A tick that was told to stop must unwind, never be reported as a service fault.
      if (signal?.aborted) throw new AbortedError(`attestation GET ${path}`, signal.reason);
      return { kind: "unavailable", why: `attestation service unreachable: ${errMsg(e)}` };
    }
    // Circle answers 404 while it has not indexed the burn yet — a normal early state, not a fault.
    if (res.status === 404) return { kind: "not-found" };
    if (!res.ok) return { kind: "unavailable", why: `attestation service answered ${res.status}` };
    let body: unknown;
    try {
      body = await res.json();
    } catch (e) {
      if (signal?.aborted) throw new AbortedError(`GET ${path} body`, signal.reason);
      return { kind: "unavailable", why: `attestation service answered unreadable JSON: ${errMsg(e)}` };
    }
    const out = parseAttestationResponse(body, expect);
    if (out.kind === "mismatch") {
      this.d.log.error("ATTESTATION MISMATCH — Circle returned a message that is not the burn we made; nothing will be delivered", {
        why: out.why,
        nonce: expect.nonce,
      });
    }
    return out;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }
}

export { CCTP_IRIS };
