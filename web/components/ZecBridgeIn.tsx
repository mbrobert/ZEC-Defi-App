/**
 * The in-app ZEC entry: bridge native ZEC into Solana through NEAR Intents without leaving the page
 * (`docs/MASTER-PLAN.md` D16, stage 1 item 3). The holder sends the ZEC from their own Zcash wallet;
 * Oilskin never holds it and never signs (`CLAUDE.md` rule 1).
 *
 * SHIPPED DARK: with `NEXT_PUBLIC_ZEC_ENTRY_ENABLED` unset this renders nothing at all. With the
 * flag on, the yield service is asked whether the entry's facts pass is complete; until it says so
 * the component prints the reason and offers nothing else, and no quote is asked of the bridge.
 * No page mounts it yet.
 *
 * The order on screen is the order of commitment: a preview that issues nothing, then the custody
 * and screening notes and one acknowledgement, then the real quote. The real quote's own numbers are
 * always shown; if they are worse than the preview the holder acknowledged, its deposit address is
 * held back until they acknowledge the real ones. The address is shown in full, never shortened.
 *
 * Once an address exists the page stops being a form and becomes a record of one transfer: inputs
 * lock, a wallet switch does not throw it away, the send prompt disappears when the deadline passes
 * or the bridge reports the deposit, and throwing the quote away needs a second click.
 */
"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import {
  BRIDGE_UNVERIFIED,
  ENTRY_SLIPPAGE_BPS,
  ENTRY_TERMINAL,
  ZCASH_ADDRESS_MAX_INPUT,
  checkZecExitDestination,
  entryQuoteWorseThan,
  formatZatoshi,
  oneClickBridgeNowMs,
  oneClickSendByMs,
  type EntryQuote,
  type EntryQuoteRead,
  type EntryStatusRead,
  type ZecEntryReadiness,
} from "@zyo/shared";
import BridgeCustodyNote from "@/components/BridgeCustodyNote";
import Chip from "@/components/Chip";
import SolanaWalletButton from "@/components/solana/SolanaWalletButton";
import { fetchEntryReadiness, fetchEntryStatus, parseZecAmount, requestEntryQuote, zecEntryOffered } from "@/lib/entry";

/** First status check comes quickly; after that, every 30 s, slowing to 5 min while the bridge cannot be read. */
const POLL_FIRST_MS = 5_000;
const POLL_MS = 30_000;
const POLL_MAX_MS = 300_000;

export default function ZecBridgeIn() {
  // Dark means absent. Read the flag before anything else and render nothing.
  if (!zecEntryOffered()) return null;
  return <ZecBridgeInOpen />;
}

/** A time with its zone named, then the same instant in UTC, so neither can be misread. */
function when(iso: string): string {
  const d = new Date(iso);
  return `${d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short", timeZoneName: "short" })} (${d.toISOString().replace("T", " ").replace(/:\d{2}\.\d{3}Z$/, "")} UTC)`;
}

function Figures({ q, testId }: { q: EntryQuote; testId: string }) {
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-[13.5px]" data-testid={testId}>
      <dt className="text-oil-ink3">You send</dt>
      <dd className="num text-right">{formatZatoshi(q.zatoshiIn)} ZEC</dd>
      <dt className="text-oil-ink3">The bridge quotes, on Solana</dt>
      <dd className="num text-right">{formatZatoshi(q.zecOut)} ZEC</dd>
      <dt className="text-oil-ink3">The least it may deliver under this quote</dt>
      <dd className="num text-right">{formatZatoshi(q.minZecOut)} ZEC</dd>
      {q.refundFee !== null && (
        <>
          <dt className="text-oil-ink3">A refund costs</dt>
          <dd className="num text-right">{formatZatoshi(q.refundFee)} ZEC</dd>
        </>
      )}
      <dt className="text-oil-ink3">The bridge&rsquo;s own time estimate</dt>
      <dd className="num text-right">about {Math.max(1, Math.round(q.timeEstimateS / 60))} min after your transfer confirms</dd>
    </dl>
  );
}

function ZecBridgeInOpen() {
  const { publicKey } = useWallet();
  const wallet = publicKey?.toBase58() ?? "";
  const [readiness, setReadiness] = useState<ZecEntryReadiness | null>(null);
  const [amount, setAmount] = useState("");
  const [refundTo, setRefundTo] = useState("");
  const [preview, setPreview] = useState<EntryQuoteRead | null>(null);
  const [real, setReal] = useState<EntryQuoteRead | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const [acknowledgedReal, setAcknowledgedReal] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<EntryStatusRead | null>(null);
  const [lastGood, setLastGood] = useState<EntryStatusRead | null>(null);
  const [copied, setCopied] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const refund = useMemo(() => checkZecExitDestination(refundTo), [refundTo]);
  const zatoshi = parseZecAmount(amount);
  const shown = preview?.kind === "quote" ? preview.quote : null;
  const issued = real?.kind === "quote" ? real.quote : null;
  const depositAddress = issued?.depositAddress ?? null;
  // Once a quote is issued it names its own wallet; the connected one no longer matters to it.
  const recipient = issued ? issued.recipient : wallet;
  const inputsKey = `${zatoshi}|${refundTo}|${wallet}`;
  const latestInputs = useRef(inputsKey);
  latestInputs.current = inputsKey;

  useEffect(() => {
    let live = true;
    fetchEntryReadiness().then((r) => live && setReadiness(r));
    return () => {
      live = false;
    };
  }, []);

  // A quote is for one amount and one pair of addresses. Before an address is issued, any change discards it.
  const discard = () => {
    setPreview(null);
    setReal(null);
    setAcknowledged(false);
    setAcknowledgedReal(false);
    setStatus(null);
    setLastGood(null);
    setCopied(false);
    setConfirmDiscard(false);
  };
  useEffect(() => {
    if (!depositAddress) discard();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wallet]);

  // The deadline is a moment, not a sentence: the page re-reads its clock while an address is live.
  useEffect(() => {
    if (!depositAddress) return;
    const t = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(t);
  }, [depositAddress]);

  // Once a deposit address exists, ask the bridge where the transfer stands until it is over.
  useEffect(() => {
    if (!issued || !depositAddress) return;
    const transfer = { depositAddress, recipient: issued.recipient, refundTo: issued.refundTo, zatoshiIn: issued.zatoshiIn, minZecOut: issued.minZecOut, requestDeadline: issued.requestDeadline };
    let live = true;
    let delay = POLL_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      if (timer) clearTimeout(timer);
      const s = await fetchEntryStatus(transfer);
      if (!live) return;
      setStatus(s);
      if (s.kind === "status") {
        setLastGood(s);
        delay = POLL_MS;
        if (ENTRY_TERMINAL.has(s.status)) return;
      } else {
        delay = Math.min(delay * 2, POLL_MAX_MS);
      }
      timer = setTimeout(tick, delay);
    };
    timer = setTimeout(tick, POLL_FIRST_MS);
    const onVisible = () => document.visibilityState === "visible" && tick();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [depositAddress]);

  if (readiness === null) return null;
  if (!readiness.ready) {
    return (
      <section className="card p-5" data-testid="zec-bridge-in" data-state="closed">
        <h2 className="text-[16px]">Bridge your ZEC into Solana</h2>
        <p className="note note-warn mt-3" data-testid="zec-bridge-in-closed">
          {readiness.reason}
        </p>
      </section>
    );
  }

  const ready = zatoshi !== null && refund.accepted && wallet !== "";
  const ask = async (dry: boolean) => {
    if (!ready || zatoshi === null || busy) return;
    const asked = inputsKey;
    if (dry) {
      setPreview(null);
      setReal(null);
    } else setReal(null);
    setAcknowledgedReal(false);
    setBusy(true);
    const r = await requestEntryQuote({ zatoshiIn: zatoshi, refundTo, solanaRecipient: wallet, dry });
    setBusy(false);
    // An answer for inputs that have since changed is dropped, not shown.
    if (latestInputs.current !== asked) return;
    if (dry) setPreview(r);
    else setReal(r);
  };
  const failure = [real, preview].find((r) => r && r.kind !== "quote");
  const worse = issued && shown ? entryQuoteWorseThan(issued, shown) : false;
  const revealed = issued !== null && (!worse || acknowledgedReal);
  // The earlier of the address's deadline and the request's refund deadline (RT-20261128-60's twin, rule 6).
  const deadlineMs = issued ? oneClickSendByMs(issued) : NaN;
  // On the latest the bridge's clock can be, like the exit's gate (RT-20261128-17, the exit's -4): a page clock running
  // slow, or set back after the quote was read, does not keep the address on show past the bridge's deadline.
  const expired = issued !== null && Number.isFinite(deadlineMs) && oneClickBridgeNowMs(issued, now) >= deadlineMs;
  const disowned = status?.kind === "not-found" || status?.kind === "mismatch";
  const seen = lastGood?.kind === "status" && lastGood.status !== "PENDING_DEPOSIT";
  const sendPrompt = revealed && !expired && !disowned && !seen;

  return (
    <section className="card p-5" data-testid="zec-bridge-in" data-state={issued ? "issued" : "open"}>
      <h2 className="text-[16px]">Bridge your ZEC into Solana</h2>
      <p className="mt-1 text-[13.5px] text-oil-ink2">
        You send ZEC from your own Zcash wallet to NEAR Intents, a bridge Oilskin does not run. It issues a token on Solana that stands for your ZEC, to your own Solana wallet. Oilskin
        does not send it for you and never holds it.
      </p>

      <div className="mt-4 grid gap-4 sm:grid-cols-2">
        <div>
          <label className="label" htmlFor="zec-in-amount">
            How much ZEC
          </label>
          <input
            id="zec-in-amount"
            className="input num"
            inputMode="decimal"
            value={amount}
            disabled={issued !== null || busy}
            onChange={(e) => {
              setAmount(e.target.value);
              discard();
            }}
            placeholder="0.5"
            autoComplete="off"
          />
        </div>
        <div>
          <span className="label">Arrives in this Solana wallet</span>
          {recipient ? (
            <p className="mono break-all text-[12.5px]" data-testid="zec-in-recipient">
              {recipient}
            </p>
          ) : (
            <SolanaWalletButton />
          )}
        </div>
      </div>

      <div className="mt-4">
        <label className="label" htmlFor="zec-in-refund">
          Your Zcash address, for a refund
        </label>
        <input
          id="zec-in-refund"
          className="input mono"
          value={refundTo}
          disabled={issued !== null || busy}
          onChange={(e) => {
            setRefundTo(e.target.value);
            discard();
          }}
          placeholder="a transparent Zcash address, starting t1 or t3"
          maxLength={ZCASH_ADDRESS_MAX_INPUT}
          spellCheck={false}
          autoComplete="off"
        />
        {refundTo.trim().length > 0 && (
          <p className="mt-2 flex flex-wrap items-start gap-2 text-[12.5px] text-oil-ink2" data-testid="zec-in-refund-note" data-accepted={refund.accepted ? "yes" : "no"}>
            <Chip kind={refund.accepted ? "good" : "warn"}>{refund.label}</Chip>
            <span>{refund.sentence}</span>
          </p>
        )}
      </div>

      {!issued && (
        <button className="btn-ghost mt-4" disabled={!ready || busy} onClick={() => ask(true)} data-testid="zec-in-preview">
          {busy ? "Asking the bridge…" : "See what you would receive"}
        </button>
      )}

      {failure && failure.kind !== "quote" && (
        <p className="note note-warn mt-4" role="alert" data-testid="zec-in-refused">
          {failure.reason}
        </p>
      )}

      {shown && !issued && (
        <div className="mt-4 space-y-4" data-testid="zec-in-quote">
          <Figures q={shown} testId="zec-in-preview-figures" />
          <p className="text-[12px] text-oil-ink3">
            The amounts and the time are the bridge&rsquo;s, read just now. &ldquo;The least it may deliver&rdquo; is the bridge&rsquo;s quote less {ENTRY_SLIPPAGE_BPS / 100} %, an
            allowance Oilskin asks for; it is not the bridge&rsquo;s fee. Oilskin has not measured how long a transfer takes.
          </p>

          {/* The risk before the button: the same block Door 1 shows on the way out, then what it points at. */}
          <BridgeCustodyNote direction="in" />
          <ul className="list-disc space-y-1 pl-5 text-[12.5px] text-oil-ink3" data-testid="route-unverified">
            {BRIDGE_UNVERIFIED.map((u) => (
              <li key={u}>{u}</li>
            ))}
          </ul>
          <p className="note text-[13px]" data-testid="zec-in-screening">
            NEAR Intents says it checks every deposit against screening providers before crediting it and may hold one that fails, and its terms bar some people and countries.
            Oilskin cannot release a held deposit and has not read how one is resolved.
          </p>
          <label className="flex cursor-pointer items-start gap-2 text-[13.5px]">
            <input type="checkbox" className="mt-1 accent-brass" checked={acknowledged} onChange={(e) => setAcknowledged(e.target.checked)} data-testid="zec-in-ack" />
            <span>
              I understand the bridge&rsquo;s signers hold the ZEC I send, during the crossing and for as long as I hold the Solana token; that the bridge may hold a deposit its screening
              flags; that the deposit and refund addresses are transparent ones anyone can see; and that a Zcash transfer cannot be undone.
            </span>
          </label>
          <button className="btn-brass" disabled={!acknowledged || busy} onClick={() => ask(false)} data-testid="zec-in-issue">
            {busy ? "Asking the bridge…" : "Get my deposit address"}
          </button>
        </div>
      )}

      {issued && depositAddress && issued.depositDeadline && (
        <div className="mt-4 space-y-3" data-testid="zec-in-issued">
          {/* The binding quote's own numbers, always. */}
          <Figures q={issued} testId="zec-in-real-figures" />

          {worse && !acknowledgedReal && (
            <div className="note note-warn space-y-2 text-[13px]" data-testid="zec-in-worse">
              <p>The quote that issued your deposit address is less good than the preview you read. These are its numbers, above; the preview&rsquo;s were:</p>
              {shown && <Figures q={shown} testId="zec-in-preview-figures" />}
              <label className="flex cursor-pointer items-start gap-2">
                <input type="checkbox" className="mt-1 accent-brass" checked={acknowledgedReal} onChange={(e) => setAcknowledgedReal(e.target.checked)} data-testid="zec-in-ack-real" />
                <span>I have read this quote&rsquo;s numbers and want its deposit address.</span>
              </label>
            </div>
          )}

          {revealed && (
            <>
              {sendPrompt ? (
                <p className="text-[13.5px]" data-testid="zec-in-send">
                  From your own Zcash wallet, send exactly <b className="num">{formatZatoshi(issued.zatoshiIn)} ZEC</b> to:
                </p>
              ) : (
                <p className="note note-warn text-[13.5px]" data-testid="zec-in-do-not-send">
                  {status && (status.kind === "not-found" || status.kind === "mismatch")
                    ? status.reason
                    : seen
                      ? "The bridge has seen a deposit to this address. Do not send to it again."
                      : "This address's deadline has passed. Do not send to it. If you already sent before the deadline, the status below is still being checked."}
                </p>
              )}
              {/* In full, never shortened: this is where the coin goes. */}
              <p className="mono break-all rounded-lg border border-oil-line bg-oil-surface p-3 text-[14px]" data-testid="zec-in-deposit-address">
                {depositAddress}
              </p>
              {sendPrompt && (
                <>
                  <div className="flex flex-wrap items-center gap-3">
                    <button
                      className="btn-ghost"
                      onClick={() => {
                        navigator.clipboard?.writeText(depositAddress).then(() => setCopied(true));
                      }}
                    >
                      {copied ? "Copied" : "Copy the address"}
                    </button>
                    <span className="text-[12.5px] text-oil-ink3">Compare every character with what your wallet shows before you send.</span>
                  </div>
                  <p className="note note-warn text-[13px]" data-testid="zec-in-deadline">
                    NEAR Intents says this address becomes inactive at <b>{when(issued.depositDeadline)}</b> and that ZEC arriving after that may be lost.
                {Date.parse(issued.requestDeadline) < Date.parse(issued.depositDeadline) && (
                  <>
                    {" "}It also says it refunds, instead of swapping, a transfer it has not finished by <b>{when(issued.requestDeadline)}</b>.
                  </>
                )} A Zcash transfer takes time
                    to confirm, and Oilskin has not read how many confirmations the bridge waits for, so send well before then. Send the exact amount.
                  </p>
                </>
              )}
            </>
          )}

          <div className="text-[13px] text-oil-ink2" data-testid="zec-in-status" data-status={lastGood?.kind === "status" ? lastGood.status : (status?.kind ?? "none")}>
            {lastGood?.kind === "status" ? (
              <p>{lastGood.sentence}</p>
            ) : status === null ? (
              <p>Checking with the bridge…</p>
            ) : status.kind !== "status" ? (
              <p>{status.reason}</p>
            ) : null}
            {status && status.kind === "unreadable" && lastGood && <p className="mt-1 text-[12px] text-oil-ink3">{status.reason}</p>}
            {lastGood?.kind === "status" &&
              [...lastGood.originTxHashes.map((h) => ["Zcash transaction", h]), ...lastGood.destinationTxHashes.map((h) => ["Solana transaction", h])].map(([label, h]) => (
                <p key={h} className="mono mt-1 break-all text-[11.5px] text-oil-ink3">
                  {label}: {h}
                </p>
              ))}
          </div>
          <p className="text-[12px] text-oil-ink3">The transfer does not depend on this page staying open. Closing it only stops the status line.</p>
          <details className="text-[12.5px] text-oil-ink3">
            <summary className="chev cursor-pointer">Keep this quote</summary>
            <p className="mt-1.5">NEAR Intents asks you to keep the signed quote in case of a dispute. Copy it somewhere of your own; this page does not store it.</p>
            <textarea className="input mono mt-1.5 h-32 text-[11px]" readOnly value={JSON.stringify(real?.kind === "quote" ? real.raw : null)} data-testid="zec-in-raw" />
          </details>
          {confirmDiscard ? (
            <div className="flex flex-wrap items-center gap-3">
              <span className="text-[12.5px]">If you already sent ZEC to this address, keep this page: a new quote will not show this transfer.</span>
              <button className="btn-ghost" onClick={discard} data-testid="zec-in-discard-confirm">
                Throw this quote away
              </button>
              <button className="btn-ghost" onClick={() => setConfirmDiscard(false)}>
                Keep it
              </button>
            </div>
          ) : (
            <button className="btn-ghost" onClick={() => setConfirmDiscard(true)} data-testid="zec-in-discard">
              Start over with a new quote
            </button>
          )}
        </div>
      )}
    </section>
  );
}
