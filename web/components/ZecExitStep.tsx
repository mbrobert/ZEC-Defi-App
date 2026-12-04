/**
 * Door 1 — the bridge-out step (MASTER-PLAN Next up 20). Mounted after the Solana close (Solana ZEC, the holder's
 * own coin leaving, or Solana USDC) and after a finished Base unwind (USDC on Base, which BUYS ZEC — a sale of USDC).
 *
 * SHIPPED DARK: with `NEXT_PUBLIC_ZEC_EXIT_ENABLED` unset this renders nothing at all — not a disabled button, not a
 * "coming soon". With the flag on, Oilskin's service is asked whether the route's facts are read; until they are,
 * only the reason renders.
 *
 * The flow is the entry's (`ZecBridgeIn`): a preview (dry, no address) → the custody, screening and transparency
 * notes and an acknowledgement → the real quote, whose deposit address is held back behind a second acknowledgement
 * when it is worse than the preview → the address in full → one transfer from the holder's own wallet for exactly the
 * quote's amount (the page builds it; the wallet signs) → the bridge's status until it is over.
 */
"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useConnection } from "@solana/wallet-adapter-react";
import {
  BRIDGE_UNVERIFIED,
  ENTRY_SLIPPAGE_BPS,
  EXIT_ORIGIN_COIN,
  EXIT_TERMINAL,
  ZCASH_ADDRESS_MAX_INPUT,
  ZEC_EXIT_TRANSPARENT_ONLY,
  checkZecExitDestination,
  exitApproveByMs,
  exitFeeAboveLine,
  exitQuoteWorseThan,
  formatUnitsExact,
  formatZatoshi,
  type ExitDepositForbidden,
  type ExitOrigin,
  type ExitQuote,
  type ExitQuoteRead,
  type ExitStatusRead,
  type ZecExitReadiness,
} from "@zyo/shared";
import BridgeCustodyNote from "@/components/BridgeCustodyNote";
import Chip from "@/components/Chip";
import { readZecScopeCheckedPrice } from "@/lib/solana/reads";
import { exitPriceRefusal, exitSendCancelled, exitSendMayHaveGone, exitShortfallAboveLine, exitSendRefusal, fetchExitReadiness, fetchExitStatus, parseCoinAmount, requestExitQuote, zecExitOffered, type ZecPriceRead } from "@/lib/exit";

const POLL_FIRST_MS = 5_000;
const POLL_MS = 30_000;
const POLL_MAX_MS = 300_000;

export type ZecExitStepProps = {
  /** The coins this mount offers, in order (Solana: ZEC first, then USDC; Base: USDC). */
  origins: ExitOrigin[];
  /** The connected wallet the coins are in: the sender and the refund address. Empty while none is connected. */
  wallet: string;
  /** Who the deposit address may never be besides the tokens and the wallet (token accounts; the Oilskin account). */
  forbidden: ExitDepositForbidden;
  /**
   * Sign and send the one transfer for exactly `q.amountIn`; resolves with the transaction id. Calls `onSubmitted`
   * the moment the transfer is broadcast, so a lost confirmation can never re-enable Send.
   */
  /** `recheck` is the page's whole send gate read fresh; a run with a wait inside it asks it again right before the transfer. */
  send: (q: ExitQuote, onSubmitted: (id: string) => void, recheck: () => Promise<string | null>) => Promise<string>;
};

/** What, in a status read, shuts Send for this address until the quote is discarded (RT-20261128-3). */
function stopReason(s: ExitStatusRead): string | null {
  if (s.kind === "not-found" || s.kind === "mismatch") return s.reason;
  if (s.kind === "status" && s.status !== "PENDING_DEPOSIT") return "The bridge already reports a transfer to this address. Do not send again.";
  return null;
}

export default function ZecExitStep(props: ZecExitStepProps) {
  // Dark means absent. Read the flag before anything else and render nothing.
  if (!zecExitOffered()) return null;
  return <ZecExitStepOpen {...props} />;
}

function when(iso: string): string {
  const d = new Date(iso);
  return `${d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short", timeZoneName: "short" })} (${d.toISOString().replace("T", " ").replace(/:\d{2}\.\d{3}Z$/, "")} UTC)`;
}

function Figures({ q, testId }: { q: ExitQuote; testId: string }) {
  const coin = EXIT_ORIGIN_COIN[q.origin];
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-[13.5px]" data-testid={testId}>
      <dt className="text-oil-ink3">You send</dt>
      <dd className="num text-right">
        {formatUnitsExact(q.amountIn, coin.decimals)} {coin.label}
      </dd>
      <dt className="text-oil-ink3">The bridge quotes, on the Zcash chain</dt>
      <dd className="num text-right">{formatZatoshi(q.zatoshiOut)} ZEC</dd>
      <dt className="text-oil-ink3">The least it may deliver under this quote</dt>
      <dd className="num text-right">{formatZatoshi(q.minZatoshiOut)} ZEC</dd>
      {q.refundFee !== null && (
        <>
          <dt className="text-oil-ink3">A refund costs</dt>
          <dd className="num text-right">
            {formatUnitsExact(q.refundFee, coin.decimals)} {coin.label}
          </dd>
        </>
      )}
      <dt className="text-oil-ink3">The bridge&rsquo;s own time estimate</dt>
      <dd className="num text-right">about {Math.max(1, Math.round(q.timeEstimateS / 60))} min after your transfer confirms</dd>
    </dl>
  );
}

function ZecExitStepOpen({ origins, wallet, forbidden, send }: ZecExitStepProps) {
  // Next up 87(a): every USDC quote is checked against Kamino's Scope ZEC price, read through the page's Solana connection.
  const { connection } = useConnection();
  const [readiness, setReadiness] = useState<ZecExitReadiness | null>(null);
  const [origin, setOrigin] = useState<ExitOrigin>(origins[0]!);
  const [amount, setAmount] = useState("");
  const [destination, setDestination] = useState("");
  const [preview, setPreview] = useState<ExitQuoteRead | null>(null);
  const [real, setReal] = useState<ExitQuoteRead | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const [acknowledgedReal, setAcknowledgedReal] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<ExitStatusRead | null>(null);
  const [lastGood, setLastGood] = useState<ExitStatusRead | null>(null);
  // RT-20261128-3: a 404, a mismatch, or a status past PENDING_DEPOSIT since the quote was issued shuts Send for good
  // (only a new quote clears it). The ref mirrors it for a re-check that runs inside a send (round two).
  const [disowned, setDisowned] = useState<string | null>(null);
  const disownedRef = useRef<string | null>(null);
  // A send whose fate the wallet could not report (RT-20261128-2's `maybeSentUntilHeight`): treated as sent, never retried.
  const [maybeSent, setMaybeSent] = useState<string | null>(null);
  // D39 (Next up 87(d)): the holder's tick that they accept a withdrawal fee above the 1 % line; any new quote unticks it.
  const [feeAccepted, setFeeAccepted] = useState(false);
  // ZEC's checked price as last read (at the quote, then at each Send re-check): only to show the tick when what
  // arrives after the bridge's fee is more than the line under it (RT-20261129-5); Send always reads it fresh.
  const [lastPrice, setLastPrice] = useState<ZecPriceRead>(null);
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState<string | null>(null);
  // Set once a transfer has been broadcast for this deposit address; Send never comes back after it (review H1).
  const [submitted, setSubmitted] = useState<string | null>(null);
  const sendLatch = useRef(false);
  const askLatch = useRef(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const coin = EXIT_ORIGIN_COIN[origin];
  const dest = useMemo(() => checkZecExitDestination(destination), [destination]);
  const units = parseCoinAmount(amount, coin.decimals);
  const shown = preview?.kind === "quote" ? preview.quote : null;
  const issued = real?.kind === "quote" ? real.quote : null;
  const depositAddress = issued?.depositAddress ?? null;
  const inputsKey = `${origin}|${units}|${destination}|${wallet}`;
  const latestInputs = useRef(inputsKey);
  latestInputs.current = inputsKey;
  const sale = origin !== "zecSolana";

  useEffect(() => {
    let live = true;
    fetchExitReadiness().then((r) => live && setReadiness(r));
    return () => {
      live = false;
    };
  }, []);

  const discard = () => {
    setPreview(null);
    setReal(null);
    setAcknowledged(false);
    setAcknowledgedReal(false);
    setStatus(null);
    setLastGood(null);
    setDisowned(null);
    disownedRef.current = null;
    setFeeAccepted(false);
    setLastPrice(null);
    setMaybeSent(null);
    setSendError(null);
    setSubmitted(null);
    setSent(null);
    sendLatch.current = false;
  };
  useEffect(() => {
    if (!depositAddress) discard();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wallet]);

  useEffect(() => {
    if (!depositAddress) return;
    const t = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(t);
  }, [depositAddress]);

  useEffect(() => {
    if (!issued || !depositAddress) return;
    let live = true;
    let delay = POLL_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      if (timer) clearTimeout(timer);
      const s = await fetchExitStatus(issued);
      if (!live) return;
      setStatus(s);
      // A 404 or a mismatch, or a status past PENDING_DEPOSIT, is latched; an unreadable read only waits.
      const stop = s.kind === "not-found" || s.kind === "mismatch" || s.kind === "status" ? stopReason(s) : null;
      if (stop) {
        setDisowned(stop);
        disownedRef.current = stop;
      }
      if (s.kind === "status") {
        setLastGood(s);
        delay = POLL_MS;
        if (EXIT_TERMINAL.has(s.status)) return;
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
      <section className="card p-5" data-testid="zec-exit" data-state="closed">
        <h2 className="text-[16px]">Send it out as ZEC</h2>
        <p className="note note-warn mt-3" data-testid="zec-exit-closed">
          {readiness.reason}
        </p>
      </section>
    );
  }

  const ready = units !== null && dest.accepted && wallet !== "";
  const ask = async (dry: boolean) => {
    if (!ready || units === null || busy || askLatch.current) return;
    askLatch.current = true;
    const asked = inputsKey;
    if (dry) {
      setPreview(null);
      setReal(null);
    } else setReal(null);
    setAcknowledgedReal(false);
    setFeeAccepted(false);
    setBusy(true);
    const r = await requestExitQuote({ origin, amount: units, recipient: destination, wallet, forbidden, dry }, {
      zecPrice: async () => {
        const p = await readZecScopeCheckedPrice(connection);
        if (latestInputs.current === asked) setLastPrice(p);
        return p;
      },
    });
    setBusy(false);
    askLatch.current = false;
    if (latestInputs.current !== asked) return;
    if (dry) setPreview(r);
    else setReal(r);
  };
  const failure = [real, preview].find((r) => r && r.kind !== "quote");
  const worse = issued && shown ? exitQuoteWorseThan(issued, shown) : false;
  const revealed = issued !== null && (!worse || acknowledgedReal);
  // The LATEST status decides; lastGood is for display only (review M1).
  const gateAt = (t: number) => (issued ? exitSendRefusal({ quote: issued, status, disowned, feeAccepted, worseUnacknowledged: worse && !acknowledgedReal, nowMs: t }) : "no quote");
  const feeAbove = issued ? exitFeeAboveLine(issued) : null;
  const shortfall = issued ? exitShortfallAboveLine(issued, lastPrice) : null;
  // RT-20261129-7: a wallet prompt has no time limit and a token transfer no deadline, so the page names the latest
  // moment to approve: the send-by time less the least window and the bridge's own time estimate.
  const approveBy = issued ? exitApproveByMs(issued) : NaN;
  // The whole gate on a status read NOW, with the latch as it stands now (a ref, not this render's state): asked at the
  // click and, by a run with a wait inside it, right before the transfer (RT-20261128-3, round two).
  const recheckNow = async (): Promise<string | null> => {
    if (!issued) return "no quote";
    const s = await fetchExitStatus(issued);
    setStatus(s);
    const stop = stopReason(s);
    if (stop) {
      setDisowned(stop);
      disownedRef.current = stop;
    }
    const gate = exitSendRefusal({ quote: issued, status: s, disowned: disownedRef.current, feeAccepted, worseUnacknowledged: worse && !acknowledgedReal, nowMs: Date.now() });
    if (gate || issued.origin === "zecSolana") return gate;
    // RT-20261129-4: a USDC quote is checked against ZEC's price again at the click and right before the transfer, not
    // only when it was issued: Send stays open for up to the quote's deadline, and ZEC moves in that time.
    let fresh: ZecPriceRead = null;
    try {
      fresh = await readZecScopeCheckedPrice(connection);
    } catch {
      fresh = null;
    }
    setLastPrice(fresh);
    return exitPriceRefusal(issued, fresh, Date.now(), feeAccepted);
  };
  const gate = submitted ? "A transfer to this address has been sent. Do not send again." : maybeSent ? maybeSent : gateAt(now);
  const doSend = async () => {
    // Re-checked against the clock at the click, not the last 15-second tick (review M2); latched against a double click.
    if (!issued || sendLatch.current || submitted || sent || maybeSent || gateAt(Date.now()) !== null) return;
    sendLatch.current = true;
    let fateUnknown = false;
    setSending(true);
    setSendError(null);
    try {
      const pre = await recheckNow();
      if (pre) {
        setSendError(pre);
        return;
      }
      setSent(await send(issued, (id) => setSubmitted(id), recheckNow));
    } catch (e) {
      setSendError(e instanceof Error ? e.message : "The transfer was not sent.");
      const notRun = exitSendCancelled(e);
      if (notRun === "cancelled") {
        // Review of Next up 152: the wallet cancelled the transfer after it was submitted — it never ran, so it is not
        // shown as "Sent"; Send stays shut for this address (a fresh quote sends again).
        fateUnknown = true;
        setSubmitted(null);
        setMaybeSent("Your wallet cancelled the transfer, so nothing went to the bridge. Take a fresh quote to send again.");
      } else if (notRun === "replaced") {
        // Another transaction took the transfer's place at its nonce: this page cannot tell what it did (round two).
        fateUnknown = true;
        setSubmitted(null);
        setMaybeSent("Another transaction from your wallet took this transfer's place, and this page cannot tell what it did. Do not send again to this address; check your wallet's activity — the status below follows the bridge.");
      }
      // The wallet signed but could not say whether the transfer reached the network: it may still land, so Send stays
      // shut for this address, as after a broadcast (RT-20261128-2, the exit's half).
      if (exitSendMayHaveGone(e)) {
        fateUnknown = true;
        setMaybeSent("A transfer to this address may already be on its way. Do not send again; the status below follows the bridge.");
      }
    } finally {
      setSending(false);
      // Only a send that never left the wallet may be tried again.
      if (!fateUnknown) sendLatch.current = false;
    }
  };

  return (
    <section className="card p-5" data-testid="zec-exit" data-state={issued ? "issued" : "open"} data-origin={origin}>
      <h2 className="text-[16px]">Send it out as ZEC</h2>
      <p className="mt-1 text-[13.5px] text-oil-ink2" data-testid="zec-exit-what">
        {sale
          ? `This buys ZEC with your ${coin.label}: a sale of USDC through NEAR Intents, a bridge Oilskin does not run, delivered as native ZEC to a Zcash address you control. Your wallet sends the USDC; Oilskin never holds it.`
          : "Your Solana ZEC goes back to the Zcash chain through NEAR Intents, a bridge Oilskin does not run, as native ZEC to a Zcash address you control. Your wallet sends it; Oilskin never holds it."}
      </p>

      {origins.length > 1 && !issued && (
        <div className="mt-4 flex flex-wrap gap-2" role="radiogroup" aria-label="Which coin to send out">
          {origins.map((o) => (
            <button
              key={o}
              className={o === origin ? "btn-brass" : "btn-ghost"}
              aria-pressed={o === origin}
              onClick={() => {
                setOrigin(o);
                setAmount("");
                discard();
              }}
              data-testid={`zec-exit-origin-${o}`}
            >
              {EXIT_ORIGIN_COIN[o].label}
            </button>
          ))}
        </div>
      )}

      <div className="mt-4 grid gap-4 sm:grid-cols-2">
        <div>
          <label className="label" htmlFor="zec-exit-amount">
            How much {coin.label}
          </label>
          <input
            id="zec-exit-amount"
            className="input num"
            inputMode="decimal"
            value={amount}
            disabled={issued !== null || busy}
            onChange={(e) => {
              setAmount(e.target.value);
              discard();
            }}
            autoComplete="off"
          />
        </div>
        <div>
          <span className="label">Sent from, and refunded to, this wallet</span>
          <p className="mono break-all text-[12.5px]" data-testid="zec-exit-wallet">
            {wallet || "Connect your wallet first."}
          </p>
        </div>
      </div>

      <p className="note mt-4" data-testid="zec-exit-transparent-only">
        {ZEC_EXIT_TRANSPARENT_ONLY}
      </p>
      <div className="mt-3">
        <label className="label" htmlFor="zec-destination">
          Your Zcash address
        </label>
        <input
          id="zec-destination"
          className="input mono"
          value={destination}
          disabled={issued !== null || busy}
          onChange={(e) => {
            setDestination(e.target.value);
            discard();
          }}
          placeholder="a transparent Zcash address, starting t1 or t3"
          maxLength={ZCASH_ADDRESS_MAX_INPUT}
          spellCheck={false}
          autoComplete="off"
        />
        {destination.trim().length > 0 && (
          <p className="mt-2 flex flex-wrap items-start gap-2 text-[12.5px] text-oil-ink2" data-testid="zec-destination-note" data-accepted={dest.accepted ? "yes" : "no"}>
            <Chip kind={dest.accepted ? "good" : "warn"}>{dest.label}</Chip>
            <span>{dest.sentence}</span>
          </p>
        )}
      </div>

      {!issued && (
        <button className="btn-ghost mt-4" disabled={!ready || busy} onClick={() => ask(true)} data-testid="zec-exit-preview">
          {busy ? "Asking the bridge…" : "See what you would receive"}
        </button>
      )}

      {failure && failure.kind !== "quote" && (
        <p className="note note-warn mt-4" role="alert" data-testid="zec-exit-refused">
          {failure.reason}
        </p>
      )}

      {shown && !issued && (
        <div className="mt-4 space-y-4" data-testid="zec-exit-quote">
          <Figures q={shown} testId="zec-exit-preview-figures" />
          <p className="text-[12px] text-oil-ink3">
            The amounts and the time are the bridge&rsquo;s, read just now. &ldquo;The least it may deliver&rdquo; is the bridge&rsquo;s quote less {ENTRY_SLIPPAGE_BPS / 100} %, an
            allowance Oilskin asks for; it is not the bridge&rsquo;s fee. Oilskin has not measured how long a transfer takes.
          </p>
          <BridgeCustodyNote direction="out" />
          <ul className="list-disc space-y-1 pl-5 text-[12.5px] text-oil-ink3" data-testid="route-unverified">
            {BRIDGE_UNVERIFIED.map((u) => (
              <li key={u}>{u}</li>
            ))}
          </ul>
          <p className="note text-[13px]" data-testid="zec-exit-screening">
            NEAR Intents says it checks every deposit against screening providers before crediting it and may hold one that fails, and its terms bar some people and countries.
            Oilskin cannot release a held deposit and has not read how one is resolved.
          </p>
          <label className="flex cursor-pointer items-start gap-2 text-[13.5px]">
            <input type="checkbox" className="mt-1 accent-brass" checked={acknowledged} onChange={(e) => setAcknowledged(e.target.checked)} data-testid="zec-exit-ack" />
            <span>
              I understand the bridge&rsquo;s signers hold what I send during the crossing; that the bridge may hold a deposit its screening flags; that the Zcash address is a
              transparent one anyone can see; that {sale ? "this sells my USDC for ZEC at the bridge's rate" : "my Solana ZEC leaves Solana"}; and that the transfer cannot be undone.
            </span>
          </label>
          <button className="btn-brass" disabled={!acknowledged || busy} onClick={() => ask(false)} data-testid="zec-exit-issue">
            {busy ? "Asking the bridge…" : "Get the deposit address"}
          </button>
        </div>
      )}

      {issued && depositAddress && issued.depositDeadline && (
        <div className="mt-4 space-y-3" data-testid="zec-exit-issued">
          <Figures q={issued} testId="zec-exit-real-figures" />

          {worse && !acknowledgedReal && (
            <div className="note note-warn space-y-2 text-[13px]" data-testid="zec-exit-worse">
              <p>The quote that issued the deposit address is less good than the preview you read. These are its numbers, above; the preview&rsquo;s were:</p>
              {shown && <Figures q={shown} testId="zec-exit-preview-figures" />}
              <label className="flex cursor-pointer items-start gap-2">
                <input type="checkbox" className="mt-1 accent-brass" checked={acknowledgedReal} onChange={(e) => setAcknowledgedReal(e.target.checked)} data-testid="zec-exit-ack-real" />
                <span>I have read this quote&rsquo;s numbers and want its deposit address.</span>
              </label>
            </div>
          )}

          {revealed && (
            <>
              <p className="text-[13.5px]">
                Your wallet will send exactly <b className="num">{formatUnitsExact(issued.amountIn, coin.decimals)} {coin.label}</b> to:
              </p>
              {/* In full, never shortened: this is where the coin goes. */}
              <p className="mono break-all rounded-lg border border-oil-line bg-oil-surface p-3 text-[14px]" data-testid="zec-exit-deposit-address">
                {depositAddress}
              </p>
              <p className="note note-warn text-[13px]" data-testid="zec-exit-deadline">
                NEAR Intents says this address becomes inactive at <b>{when(issued.depositDeadline)}</b> and that coins arriving after that may be lost.
                {Date.parse(issued.requestDeadline) < Date.parse(issued.depositDeadline) && (
                  <>
                    {" "}It also says it refunds, instead of swapping, a transfer it has not finished by <b>{when(issued.requestDeadline)}</b>.
                  </>
                )} Oilskin has not read how many
                confirmations the bridge waits for. Compare the address with what your wallet shows before you approve.
              </p>
              {Number.isFinite(approveBy) && !sent && !submitted && (
                <p className="note text-[13px]" data-testid="zec-exit-approve-by">
                  Approve the transfer in your wallet before <b>{when(new Date(approveBy).toISOString())}</b>. If your wallet asks you after that, decline it and ask for a new
                  quote: a transfer that reaches the address late may be lost.
                </p>
              )}
              {gate !== null && !sent && !submitted && (
                <p className="note note-warn text-[13.5px]" data-testid="zec-exit-do-not-send">
                  {gate}
                </p>
              )}
              {(feeAbove || shortfall) && !sent && !submitted && (
                // D39 (Next up 87(d)): above the 1 % line the holder may still send, if they accept the fee in so many words
                <label className="flex cursor-pointer items-start gap-2 text-[13.5px]" data-testid="zec-exit-fee-line">
                  <input
                    type="checkbox"
                    className="mt-1 accent-brass"
                    checked={feeAccepted}
                    disabled={sending || maybeSent !== null}
                    onChange={(e) => setFeeAccepted(e.target.checked)}
                    data-testid="zec-exit-fee-accept"
                  />
                  <span>
                    {feeAbove ? (
                      <>
                        I accept a fee of {formatZatoshi(feeAbove.feeZatoshi)} ZEC ({feeAbove.percentText} % {feeAbove.of === "of what you send" ? "of what I send" : "of the ZEC my USDC buys"}), above Oilskin&rsquo;s 1 % line.
                      </>
                    ) : (
                      "I accept the bridge's fee."
                    )}
                    {shortfall && <> {shortfall.sentence}</>}
                  </span>
                </label>
              )}
              {!sent && !submitted && (
                <button className="btn-brass" disabled={gate !== null || sending} onClick={doSend} data-testid="zec-exit-send">
                  {sending ? (Number.isFinite(approveBy) ? `Approve in your wallet before ${new Date(approveBy).toLocaleTimeString(undefined, { timeStyle: "short" })}, or decline…` : "Follow the prompt in your wallet…") : `Send ${formatUnitsExact(issued.amountIn, coin.decimals)} ${coin.label}`}
                </button>
              )}
              {sendError && (
                <p className="note note-warn text-[13px]" role="alert" data-testid="zec-exit-send-error">
                  {sendError}
                </p>
              )}
              {(sent ?? submitted) && (
                <p className="mono break-all text-[12px] text-oil-ink3" data-testid="zec-exit-sent">
                  Sent: {sent ?? submitted}
                  {!sent && " (its confirmation was not seen yet; the status below follows the bridge)"}
                </p>
              )}
            </>
          )}

          <div className="text-[13px] text-oil-ink2" data-testid="zec-exit-status" data-status={lastGood?.kind === "status" ? lastGood.status : (status?.kind ?? "none")}>
            {lastGood?.kind === "status" ? <p>{lastGood.sentence}</p> : status === null ? <p>Checking with the bridge…</p> : status.kind !== "status" ? <p>{status.reason}</p> : null}
          </div>
          <details className="text-[12.5px] text-oil-ink3">
            <summary className="chev cursor-pointer">Keep this quote</summary>
            <p className="mt-1.5">NEAR Intents asks you to keep the signed quote in case of a dispute. Copy it somewhere of your own; this page does not store it.</p>
            <textarea className="input mono mt-1.5 h-32 text-[11px]" readOnly value={JSON.stringify(real?.kind === "quote" ? real.raw : null)} data-testid="zec-exit-raw" />
          </details>
        </div>
      )}
    </section>
  );
}
