"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { PublicKey } from "@solana/web3.js";
import SolanaPositionCard from "@/components/solana/SolanaPositionCard";
import SolanaWalletButton from "@/components/solana/SolanaWalletButton";
import { SOLANA_ENV } from "@/lib/solana/env";
import { closeSteps, runSolanaClose, runSolanaGrantOnly, runSolanaRevokeAll, solanaRunSaidWhy, type SolanaStepEvent } from "@/lib/solana/execute";
import { existingFromPosition, keeperMaySellFor, positionMoved, priorNoSellOf, resizeOffer } from "@/lib/solana/plan";
import { useMode } from "@/lib/mode";
import { readSolanaPosition } from "@/lib/solana/reads";
import { useSolanaBorrowView, useSolanaPosition, useSolanaSession } from "@/lib/solana/hooks";
import { BlurFade } from "@/components/magicui/BlurFade";
import Chip from "@/components/Chip";
import ZecExitStep from "@/components/ZecExitStep";
import { runSolanaExit, solanaExitForbidden } from "@/lib/solana/exit";
import { SOLANA_FARM_SETUP } from "@/lib/solana/copy";

/** "Step N", or for the Kamino farm-state init sent before step N its own label (Next up 29): never the step itself. */
function stepLabel(e: SolanaStepEvent): string {
  return e.setup ? `Before step ${e.step + 1}, Kamino setup` : `Step ${e.step + 1}`;
}

/** The Solana positions page: the connected wallet's account, or the way to open one; the exit hatch is one button. */
export default function SolanaPage() {
  const s = useSolanaSession();
  const { connection } = useConnection();
  const wallet = useWallet();
  const { position, loading, error, refetch } = useSolanaPosition();
  const { view } = useSolanaBorrowView({});
  const [events, setEvents] = useState<SolanaStepEvent[]>([]);
  const [busy, setBusy] = useState(false);
  // A refusal before any wallet prompt has no step event to say it: it is said here.
  const [problem, setProblem] = useState<string | null>(null);
  // Door 1 (Next up 20): offered only once a close has FINISHED and its ZEC and USDC are in the wallet.
  const [closedDone, setClosedDone] = useState(false);
  const walletKey = s.publicKey?.toBase58() ?? "";
  useEffect(() => setClosedDone(false), [walletKey]);
  const [nowS, setNowS] = useState(Math.floor(Date.now() / 1000));
  useEffect(() => {
    if (!s.connected) return;
    const readClock = () =>
      connection
        .getSlot("confirmed")
        .then((slot) => connection.getBlockTime(slot))
        .then((t) => t && setNowS(t))
        .catch(() => {});
    readClock();
    // RT-20261128-10: re-read with every position read and once a minute while the tab is open, so a grant that lapses
    // with the page open is shown lapsed and offered a resize (the offer is judged at the chain's time, not at connect)
    const tick = setInterval(readClock, 60_000);
    return () => clearInterval(tick);
  }, [connection, s.connected, position]);

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setEvents([]);
    setProblem(null);
    said.current = [];
    try {
      await fn();
    } catch (e) {
      // a failure on the last line already says why; anything else (a read that threw after a landed step or a
      // forgiven setup, or before any prompt) is said here
      if (!solanaRunSaidWhy(said.current)) setProblem(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
      refetch();
    }
  };
  const said = useRef<SolanaStepEvent[]>([]);
  const emit = (e: SolanaStepEvent) => {
    // a setup line's progress says nothing about why a later read failed, nor does a setup failure forgiven after it
    // (review of Next up 29; RT-20261129-3): `solanaRunSaidWhy` decides from the last line
    said.current = [...said.current, e];
    setEvents((xs) => [...xs, e]);
  };
  const programId = s.configured ? new PublicKey(SOLANA_ENV.programId) : null;
  // Next up 18: a loan whose keeper permission falls short of it — a grant step that never landed, a top-up that
  // signed none — can be re-sized on its own. The sentence is the same one the open shows for its grant step; the
  // signed size comes from a fresh read at the click, never from what this page last showed.
  const keeperKey = s.keeperConfigured ? new PublicKey(SOLANA_ENV.keeper) : null;
  // The owner's last "no selling" holds even after that grant lapsed: a resize never turns selling on by itself.
  const priorNoSell = priorNoSellOf(position);
  // Next up 18b: in Advanced mode the owner chooses, as in the open wizard (an Advanced "no" whose grant never landed
  // leaves no record, so the earlier grant alone cannot say it). ONE value feeds the sentence shown and the grant signed.
  const { mode: productMode } = useMode();
  const [resizeSellChoice, setResizeSellChoice] = useState(true);
  // The default follows the position read NOW: a "no" left by another wallet or an earlier grant does not carry over.
  useEffect(() => setResizeSellChoice(!priorNoSell), [priorNoSell, walletKey]);
  const keeperMaySell = keeperMaySellFor({ productMode, chosen: resizeSellChoice, priorNoSell });
  // Review of 18b: the click fixes the value signed, and while that run is in flight the card shows THAT value — a
  // radio flip or a Simple/Advanced switch mid-flight cannot make the screen say one thing while the wallet signs another.
  const signingChoice = useRef<boolean | null>(null);
  const shownMaySell = busy && signingChoice.current !== null ? signingChoice.current : keeperMaySell;
  const resize = keeperKey && position ? resizeOffer(position, nowS, shownMaySell) : null;
  const walletLike = s.publicKey && wallet.sendTransaction ? { publicKey: s.publicKey, sendTransaction: (tx: Parameters<typeof wallet.sendTransaction>[0], c: Parameters<typeof wallet.sendTransaction>[1]) => wallet.sendTransaction(tx, c) } : null;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <BlurFade>
          <h1 className="text-[24px]">ZEC on Solana</h1>
          <p className="mt-1 text-[13.5px] text-oil-ink2">Your ZEC on Kamino, with a keeper watching its health.</p>
        </BlurFade>
        <div className="flex items-center gap-3">
          <SolanaWalletButton />
          <Link href="/solana/new" className="btn btn-brass" data-testid="sol-new">
            New position
          </Link>
        </div>
      </div>
      {!s.configured && (
        <div className="card p-4 text-[13px] text-oil-ink2">
          <Chip kind="mute">demo</Chip> This build names no Solana program, so these pages run on a snapshot of Kamino&rsquo;s market.
        </div>
      )}
      {s.configured && !s.connected && <div className="card p-4 text-[13px] text-oil-ink2">Connect a Solana wallet to see your position.</div>}
      {s.connected && loading && !position && <div className="card p-4 text-[13px] text-oil-ink2">Reading your account…</div>}
      {error && <div className="card p-4 text-[13px] text-oil-crit">Could not read your account: {error}</div>}
      {s.connected && position && !position.exists && (
        <div className="card p-4 text-[13px] text-oil-ink2">
          No Oilskin account on Solana for this wallet yet.{" "}
          <Link href="/solana/new" className="underline">
            Open one
          </Link>
          .
        </div>
      )}
      {s.connected && position && position.exists && programId && walletLike && (
        <SolanaPositionCard position={position} view={view} nowS={nowS} busy={busy} onClose={() =>
            act(async () => {
              setClosedDone(false);
              await runSolanaClose({ conn: connection, wallet: walletLike, programId, position, emit });
              setClosedDone(true);
            })
          } onRevoke={() => act(() => runSolanaRevokeAll(connection, walletLike, programId, position.account, emit))}
          resize={
            resize && keeperKey
              ? {
                  sentence: resize.sentence,
                  keeperMaySell: resize.keeperMaySell,
                  onKeeperMaySell: productMode === "advanced" ? setResizeSellChoice : undefined,
                  onResize: () => {
                    const signed = keeperMaySell;
                    signingChoice.current = keeperMaySell;
                    act(async () => {
                      try {
                        const slot = await connection.getSlot("confirmed");
                        const t = (await connection.getBlockTime(slot)) ?? Math.floor(Date.now() / 1000);
                        const fresh = await readSolanaPosition(connection, programId, walletLike.publicKey, keeperKey);
                        // The size signed is the size shown: if the position moved between them, refuse and re-read.
                        // RT-20261128-10: both sides at the click's clock — a period roll or an expiry since the page set its
                        // clock is not a move
                        // an earlier "no selling" that appeared (or went) since this page read the position changes the choice shown
                        if (priorNoSellOf(fresh) !== priorNoSellOf(position)) throw new Error("Your keeper permission changed since this page read it, so the choice shown is out of date. Nothing was signed. Look again and resize.");
                        if (positionMoved(position && position.exists ? existingFromPosition(position, t) : undefined, existingFromPosition(fresh, t))) throw new Error("Your position changed since this page read it, so the size shown is out of date. Nothing was signed. Look at the new size and resize again.");
                        return await runSolanaGrantOnly({ conn: connection, wallet: walletLike, programId, account: fresh.account, keeper: keeperKey, existing: existingFromPosition(fresh, t), nowS: t, grantChoice: { keeperMaySell: signed }, emit });
                      } finally {
                        signingChoice.current = null;
                      }
                    });
                  },
                }
              : null
          }
        />
      )}
      {position && position.exists && events.length === 0 && !busy && (
        <div className="card p-4 text-[12.5px] text-oil-ink3">
          Closing signs {closeSteps(position).length} transaction{closeSteps(position).length === 1 ? "" : "s"}.
        </div>
      )}
      {problem && <div className="card p-4 text-[13px] text-oil-crit" data-testid="sol-problem">{problem}</div>}
      {events.length > 0 && (
        <ol className="card p-4 space-y-1 text-[13px]" data-testid="sol-events">
          {events.map((e, i) => (
            <li key={i}>
              {e.type === "signing" && `${stepLabel(e)}: waiting for your wallet…`}
              {e.type === "submitted" && `${stepLabel(e)}: submitted ${e.signature.slice(0, 12)}…`}
              {e.type === "done" && (e.setup && !e.signature ? `${stepLabel(e)}: ${SOLANA_FARM_SETUP.already}` : `${stepLabel(e)}: confirmed.`)}
              {e.type === "failed" && <span className="text-oil-crit">{stepLabel(e)}: {e.error}</span>}
            </li>
          ))}
        </ol>
      )}
      {closedDone && s.publicKey && walletLike && programId && (
        <ZecExitStep
          origins={["zecSolana", "usdcSolana"]}
          wallet={s.publicKey.toBase58()}
          forbidden={{ addresses: [...solanaExitForbidden(s.publicKey).addresses, programId.toBase58()] }}
          send={(q, onSubmitted) => runSolanaExit(connection, walletLike, q, emit, onSubmitted)}
        />
      )}
      <Link href="/docs" className="text-[13px] underline" data-testid="sol-docs-link">
        Risks and how it works
      </Link>
    </div>
  );
}
