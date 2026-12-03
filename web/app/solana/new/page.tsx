"use client";

import { Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { PublicKey } from "@solana/web3.js";
import Steps from "@/components/Steps";
import BridgedZecStep from "@/components/solana/wizard/BridgedZecStep";
import AmountStep from "@/components/solana/wizard/AmountStep";
import HfStep from "@/components/solana/wizard/HfStep";
import SolanaReviewStep, { liquidationRisk } from "@/components/solana/wizard/SolanaReviewStep";
import DeployStep from "@/components/solana/wizard/DeployStep";
import { useLoopForecast } from "@/lib/solana/hooks";
import { crossingSteps, DEFAULT_LOOP_CHOICE, planLoop, type LoopChoice } from "@/lib/solana/loop";
import SolanaSignStep from "@/components/solana/wizard/SolanaSignStep";
import { SOLANA_ENV } from "@/lib/solana/env";
import { maybeSentStep, runSolanaOpen, settleOpenProgress, type OpenProgress, type SettledSteps, type SolanaEmit } from "@/lib/solana/execute";
import { EMPTY_SIGN, type SignState } from "@/components/solana/wizard/SolanaSignStep";
import { useMode } from "@/lib/mode";
import { useSolanaBorrowView, useSolanaPosition, useSolanaSession, useZecChainPrice } from "@/lib/solana/hooks";
import { accountAfterOpen, accountOpenProblem, clampSolanaHf, hfAcknowledgmentProblem, decideAfterExpiry, hfForAcknowledgment, existingFromPosition, expectedAfterLanded, fromUnits, keeperMaySellFor, openSteps, priorNoSellOf, planSolanaOpen, positionMoved, resumeBorrowProblem, SolanaReviewAgainError, SOLANA_WIZARD_STEPS, solanaHfBounds, type AccountAfterOpen, type OpenStep, type OpenStepId, type SolanaExistingPosition, type SolanaOpenPlan } from "@/lib/solana/plan";
import { readSolanaPosition } from "@/lib/solana/reads";
import { readObligationFarms } from "@/lib/solana/farms";
import { readReserveOracles } from "@/lib/solana/oracles";
import { needsHfAcknowledgment } from "@/lib/wizard";
import { accountPda, obligationPda } from "@/lib/solana/addresses";
import { BlurFade } from "@/components/magicui/BlurFade";
import { canSignWithView, priceCrossCheckProblem, SOLANA_STALE_VIEW_WORDS } from "@/lib/solana/sign-gate";

export default function SolanaNewPositionPage() {
  return (
    <Suspense fallback={null}>
      <SolanaWizard />
    </Suspense>
  );
}


function SolanaWizard() {
  const s = useSolanaSession();
  const { connection } = useConnection();
  const wallet = useWallet();
  const { position, loading: positionLoading, error: positionError, refetch: refetchPosition } = useSolanaPosition();
  // RT-20261124-21: a grant replaces the keeper's budgets, so a returning account's open is sized from the position it
  // already holds (one read, one slot), plus what a live grant has already spent this period (`existingFromPosition`).
  // In a live session that read must have answered — for THIS wallet — before anything is reviewed or signed: a
  // failed, unfinished or other wallet's read must not pass as "a fresh account" (`position?.exists ?? false`).
  const existing = useMemo(() => (position ? existingFromPosition(position, Date.now() / 1000) : undefined), [position]);
  const positionProblem =
    s.mode !== "live" ? null
    : positionError !== null ? "Oilskin could not read your current position on Solana, so it cannot size the keeper's permission for what you already hold. Nothing was signed."
    : positionLoading || position === null || !s.publicKey || !position.owner.equals(s.publicKey) ? "Reading your current position on Solana…"
    : null;
  // The owner's earlier "no" (live or lapsed — RT-20261128-11, the dashboard's reading): kept unless they change it in Advanced mode.
  const walletKey = s.publicKey?.toBase58() ?? "";
  const priorNoSell = priorNoSellOf(position && s.publicKey && position.owner.equals(s.publicKey) ? position : null);
  const [step, setStep] = useState(0);
  const [ackBridged, setAckBridged] = useState(false);
  const [amount, setAmount] = useState("");
  const [entryHf, setEntryHf] = useState<number>(Number.POSITIVE_INFINITY);
  const [hfTouched, setHfTouched] = useState(false);
  const [ackHf, setAckHf] = useState(false);
  const [ackReview, setAckReview] = useState(false);
  // Why the owner was sent back from the sign step to the review (a refusal before anything was sent).
  const [reviewNote, setReviewNote] = useState<string | null>(null);
  // where the borrowed USDC goes (the cross-chain loop, D6); the default is to keep it on Solana
  const [loop, setLoop] = useState<LoopChoice>(DEFAULT_LOOP_CHOICE);
  const [ackLoop, setAckLoop] = useState(false);
  // Advanced mode's one extra decision inside the grant; Simple mode takes Oilskin's default whatever was chosen before the switch
  const { mode: productMode } = useMode();
  const [keeperMaySellChoice, setKeeperMaySell] = useState(true);
  useEffect(() => {
    // two-way and per wallet, as the dashboard (fresh-eyes review of RT-20261128-11): another wallet's "no" never carries over
    setKeeperMaySell(!priorNoSell);
  }, [priorNoSell, walletKey]);
  const keeperMaySell = keeperMaySellFor({ productMode, chosen: keeperMaySellChoice, priorNoSell });

  const collateralZec = Number(amount) > 0 ? Number(amount) : 0;
  // the pool view (no query) for step 2; the priced view for steps 3–5 once an amount exists
  const { view: poolView } = useSolanaBorrowView({});
  const chainZec = useZecChainPrice();
  const bounds = useMemo(() => solanaHfBounds(poolView), [poolView]);
  // the first time the user reaches the slider it sits at the most Kamino allows (the lowest HF offered), like Base's default mark
  const hf = hfTouched || !bounds ? entryHf : bounds.minHf;
  const draftPlan = useMemo(() => (collateralZec > 0 ? planSolanaOpen({ collateralZec, entryHf: hf, view: poolView }) : null), [collateralZec, hf, poolView]);
  const { view: pricedView } = useSolanaBorrowView(collateralZec > 0 ? { collateralZec, amountUsdc: draftPlan && draftPlan.borrowUsdc > 0 ? draftPlan.borrowUsdc : null, entryHf: Number.isFinite(hf) ? hf : null } : {});
  const view = collateralZec > 0 ? pricedView : poolView;
  const plan = useMemo(() => (collateralZec > 0 ? planSolanaOpen({ collateralZec, entryHf: hf, view: poolView }) : null), [collateralZec, hf, poolView]);
  // Next up 19: the whole account after this open (null on a first open), which Kamino and the entry floor count.
  const account = useMemo(() => (plan ? accountAfterOpen(plan, existing, poolView.usdcPriceUsd ?? 1) : null), [plan, existing, poolView.usdcPriceUsd]);
  // The borrow the program would refuse for the whole loan, said before anything is signed (Next up 19 review).
  const accountProblem = plan ? accountOpenProblem(account, poolView, plan.borrowUsdc > 0) : null;
  const steps = plan ? openSteps(plan, { accountExists: position?.exists ?? false, keeperConfigured: s.keeperConfigured, keeperMaySell, existing, account }) : [];
  const { forecast: loopForecast, loading: loopLoading } = useLoopForecast({ entryHf: Number.isFinite(hf) ? hf : undefined, depositUsd: plan?.collateralUsd, enabled: !!plan && plan.borrowUsdc > 0 });
  const loopPlan = plan ? planLoop(plan, loop, loopForecast) : null;
  const onLoop = (c: LoopChoice) => {
    setLoop(c);
    setAckLoop(false);
  };
  const walletZec = s.connected && position ? fromUnits(position.walletZec.amount, 8) : null;

  const onHf = (v: number) => {
    setHfTouched(true);
    setEntryHf(bounds ? clampSolanaHf(v, bounds) : v);
    setAckHf(false);
    setAckLoop(false);
  };
  // In a live session nothing is sized or signed from the offline snapshot or a stale read (both views: the plan is sized from the pool view).
  // …and the price the loan is sized from must agree with Scope's own entry, read through the wallet's RPC.
  const priceProblem = priceCrossCheckProblem({ sessionMode: s.mode, servicePriceUsd: poolView.zecPriceUsd, chain: chainZec, now: Date.now() });
  const viewOk = canSignWithView(poolView, s.mode, Date.now()) && canSignWithView(view, s.mode, Date.now()) && priceProblem === null;
  const canContinue =
    step === 0 ? ackBridged
    : step === 1 ? collateralZec > 0 && !!plan
    : step === 2 ? !!plan && (!needsHfAcknowledgment(hfForAcknowledgment(hf, account)) || ackHf)
    : step === 3 ? loopPlan !== null && (loopPlan.kind === "keep" || (ackLoop && loopPlan.allowed))
    : step === 4 ? ackReview && view.allowed && viewOk && positionProblem === null && accountProblem === null && hfAcknowledgmentProblem(hf, account, ackHf) === null
    : false;

  // What the open was reviewed and first signed against (Next up 18): a resume continues THAT open — its plan, its
  // shown steps, its sell choice — and checks the position against it plus what landed, never against a re-read.
  // Captured at the first Sign and kept for every later attempt on this page — sent or not — so a position re-read
  // between attempts never becomes the thing a retry is checked against (fresh-eyes review of Next up 18, M4).
  const baseline = useRef<{ owner: string; existing?: SolanaExistingPosition; plan: SolanaOpenPlan; steps: OpenStep[]; keeperMaySell: boolean; account: AccountAfterOpen | null } | null>(null);
  // The sign step's progress lives here, not in the step: the step mounts only while there is a plan to show, and
  // what landed must survive it mounting again (fresh-eyes review of Next up 18, H-1).
  const [sign, setSign] = useState<SignState>(EMPTY_SIGN);
  const run = async (emit: SolanaEmit, progress: OpenProgress): Promise<string[]> => {
    if (!s.publicKey || !wallet.sendTransaction) throw new Error("no wallet");
    // A resume only once something was sent — or may have been: a `failed` step is a send that threw, not a refusal
    // (RT-20261128-2); an attempt that sent nothing is a fresh start, checked as one.
    const resume = Object.values(progress).some((p) => p && (p.state === "done" || !!p.signature || p.state === "failed"));
    if (resume && baseline.current === null) throw new Error("Oilskin lost track of this open. Nothing more was signed. Check your position on the Solana page before signing anything.");
    if (!resume) {
      if (!plan) throw new Error("no wallet");
      if (!viewOk) throw new Error(SOLANA_STALE_VIEW_WORDS);
      if (positionProblem !== null) throw new Error(positionProblem);
      baseline.current ??= { owner: s.publicKey.toBase58(), existing, plan, steps, keeperMaySell, account };
    }
    const b = baseline.current;
    if (!b) throw new Error("Oilskin lost track of this open. Nothing was signed. Check your position on the Solana page before signing anything.");
    if (b.owner !== s.publicKey.toBase58()) throw new Error("This open was started from another wallet. Nothing was signed. Reconnect that wallet, or reload the page to start again.");
    // Each sent step's own fate, from its signature: a step that may still land refuses here, before any prompt.
    const settled: SettledSteps = resume ? await settleOpenProgress(connection, progress) : new Set<OpenStepId>();
    // RT-20261128-2: a step whose send threw (no signature) is decided below from the position, once it can no longer land
    const maybeSent = resume ? maybeSentStep(progress) : null;
    let landed: Set<OpenStepId> = settled;
    // A step the chain shows landed is shown done, with its signature, whatever the last attempt saw of it.
    b.steps.forEach((x, i) => {
      const p = progress[x.id];
      if (landed.has(x.id) && p?.state !== "done" && p?.signature) emit({ type: "done", step: i, signature: p.signature });
    });
    const left = b.steps.filter((x) => !landed.has(x.id)).map((x) => x.id);
    // Every step landed (a grant whose confirmation was lost, settled now): the open is done; nothing to sign.
    if (left.length === 0) return [];
    // A resume that still deposits or borrows is held to the same checks as the first attempt: a fresh, readable
    // market view and its price check, and a borrow that is still at the health factor the owner chose (M3).
    if (left.includes("deposit") || left.includes("borrow")) {
      if (!viewOk) throw new Error(priceProblem ?? SOLANA_STALE_VIEW_WORDS);
    }
    // Every attempt that still borrows — a resume, or a retry after a declined prompt an hour later — borrows the
    // reviewed amount only while today's price still puts it at the health factor the owner chose (second review, M2).
    if (left.includes("borrow")) {
      const today = planSolanaOpen({ collateralZec: b.plan.collateralZec, entryHf: b.plan.entryHf, view: poolView });
      const p = resumeBorrowProblem(b.plan, today);
      if (p) throw new Error(p);
    }
    const programId = new PublicKey(SOLANA_ENV.programId);
    const slot = await connection.getSlot("confirmed");
    const nowS = (await connection.getBlockTime(slot)) ?? Math.floor(Date.now() / 1000);
    // Size from the position as it is NOW, not as the review step read it; if it moved in a way the review did not
    // show (another tab's open, a keeper action, a revoke), refuse before any prompt and re-read (RT-20261124-21).
    const fresh = await readSolanaPosition(connection, programId, s.publicKey, s.keeperConfigured ? new PublicKey(SOLANA_ENV.keeper) : null, { minContextSlot: settled.atSlot });
    const freshExisting = existingFromPosition(fresh, nowS);
    // RT-20261124-27: both reserves' Kamino farms, read at signing; the open passes them and creates a missing user state.
    const farms = await readObligationFarms(connection, obligationPda(accountPda(programId, s.publicKey)));
    // RT-20261127-2: both reserves' price oracles, read at signing (a feed Kamino moved is followed, never pinned).
    const oracles = await readReserveOracles(connection);
    const decided = decideAfterExpiry(b.existing, b.plan, landed, maybeSent, freshExisting);
    if (decided === null) {
      refetchPosition();
      if (!resume) {
        // Nothing of this open was sent: clear it and go back to the review, which shows the numbers as they are now
        // (second review, M1 — the sign step has no Back, and a kept baseline would refuse every later click).
        const msg = "Your position on Solana changed since this page read it, so the keeper's permission shown was out of date. Nothing was signed. Here are the numbers as they are now.";
        baseline.current = null;
        setSign(EMPTY_SIGN);
        setAckReview(false);
        setReviewNote(msg);
        setStep(4);
        throw new SolanaReviewAgainError(msg);
      }
      // RT-20261128-2: a step whose send threw may be what moved it — this page never guesses that it landed
      if (maybeSent !== null) throw new Error("A step whose sending reported an error may have gone through: your position is not what the steps this page saw land would leave. Nothing more was signed. Check your position on the Solana page before signing anything; if the keeper's permission falls short there, Resize protection signs it on its own.");
      throw new Error("Your position on Solana is not what this open plus the steps that went through would leave — the keeper acted, another tab signed, or the keeper's permission rolled over or ran out. Nothing more was signed. Check your position on the Solana page; if the keeper's permission falls short there, Resize protection signs it on its own.");
    }
    landed = decided;
    return runSolanaOpen({
      conn: connection,
      wallet: { publicKey: s.publicKey, sendTransaction: (tx, c) => wallet.sendTransaction(tx, c) },
      programId,
      account: accountPda(programId, s.publicKey),
      keeper: s.keeperConfigured ? new PublicKey(SOLANA_ENV.keeper) : null,
      plan: b.plan,
      accountExists: fresh.exists,
      existing: freshExisting,
      farms,
      oracles,
      nowS,
      grantChoice: { keeperMaySell: b.keeperMaySell },
      landed,
      shownOrder: b.steps.map((x) => x.id),
      emit,
    });
  };

  return (
    <div className="mx-auto max-w-[760px] space-y-6">
      <BlurFade>
        <h1 className="text-[24px]">ZEC on Solana → USDC on Kamino</h1>
        {s.mode === "demo" && <p className="mt-1 text-[13.5px] text-oil-ink2">Demo mode: the market is a snapshot and nothing can be signed.</p>}
      </BlurFade>
      <Steps steps={[...SOLANA_WIZARD_STEPS]} current={step} />
      <div className="card p-6">
        {/* Keyed by step: each panel arrives with a short Blur Fade, as in the Base wizard. */}
        <BlurFade key={step} duration={0.35} offset={6}>
        {step === 0 && <BridgedZecStep acknowledged={ackBridged} onAcknowledge={setAckBridged} />}
        {step === 1 && <AmountStep amount={amount} onAmount={setAmount} view={view} walletZec={walletZec} mode={s.mode} />}
        {step === 2 && plan && bounds && <HfStep account={account} plan={plan} bounds={bounds} view={view} entryHf={hf} onChange={onHf} acknowledged={ackHf} onAcknowledge={setAckHf} keeperProtection={s.keeperConfigured} />}
        {step === 3 && plan && loopPlan && <DeployStep plan={plan} forecast={loopForecast} loading={loopLoading} choice={loop} loop={loopPlan} onChoice={onLoop} acknowledged={ackLoop} onAcknowledge={setAckLoop} />}
        {step === 4 && reviewNote && <p className="mb-3 text-[13px] text-oil-crit" data-testid="sol-review-again">{reviewNote}</p>}
        {step === 4 && plan && <SolanaReviewStep account={account} plan={plan} view={view} steps={steps} loop={loopPlan} acknowledged={ackReview} onAcknowledge={(v: boolean) => { setAckReview(v); if (v) setReviewNote(null); }} mode={s.mode} productMode={productMode} keeperMaySell={keeperMaySell} onKeeperMaySell={setKeeperMaySell} />}
        {/* Once the open began, it is shown as it was signed, whatever the live plan does meanwhile (a view refresh can
            leave no plan for a moment; the step must not unmount and forget what landed). */}
        {step === 5 && (baseline.current || plan) && <SolanaSignStep riskLine={liquidationRisk(baseline.current?.plan ?? plan!, baseline.current?.account ?? account)} steps={baseline.current?.steps ?? steps} afterwards={loopPlan ? crossingSteps(loopPlan) : []} mode={s.mode} run={run} onSettled={refetchPosition} sign={sign} onSign={setSign} />}
        </BlurFade>
        {positionProblem !== null && step >= 4 && (
          <p className="mt-4 text-[13px] text-oil-crit" data-testid="sol-position-unread">
            {positionProblem}{" "}
            {positionError !== null && (
              <button type="button" className="underline" onClick={refetchPosition} data-testid="sol-position-retry">
                Read it again
              </button>
            )}
          </p>
        )}
        {step === 4 && accountProblem === null && hfAcknowledgmentProblem(hf, account, ackHf) !== null && (
          <p className="mt-4 text-[13px] text-oil-crit" data-testid="sol-ack-problem">{hfAcknowledgmentProblem(hf, account, ackHf)}</p>
        )}
        {accountProblem !== null && step >= 2 && step <= 4 && (
          <p className="mt-4 text-[13px] text-oil-crit" data-testid="sol-account-problem">{accountProblem}</p>
        )}
        {!viewOk && step >= 4 && (
          <p className="mt-4 text-[13px] text-oil-crit" data-testid="sol-stale-view">{priceProblem ?? SOLANA_STALE_VIEW_WORDS}</p>
        )}
        {step < 5 && (
          <div className="mt-6 flex justify-between">
            <button className="btn-ghost" onClick={() => setStep((x) => Math.max(0, x - 1))} disabled={step === 0} data-testid="sol-wizard-back">
              Back
            </button>
            <button className="btn btn-brass" onClick={() => setStep((x) => x + 1)} disabled={!canContinue} data-testid="sol-wizard-next">
              {step === 4 ? "Continue to sign" : "Continue"}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
