"use client";

import { Suspense, useEffect, useMemo, useState } from "react";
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
import { runSolanaOpen, type SolanaEmit } from "@/lib/solana/execute";
import { useMode } from "@/lib/mode";
import { useSolanaBorrowView, useSolanaPosition, useSolanaSession, useZecChainPrice } from "@/lib/solana/hooks";
import { clampSolanaHf, existingFromPosition, fromUnits, openSteps, planSolanaOpen, SOLANA_WIZARD_STEPS, solanaHfBounds, type SolanaExistingPosition } from "@/lib/solana/plan";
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

/**
 * True when the position read at signing differs from the one the review showed in a way that changes the grant: the
 * account appearing or going, collateral or a live grant changing, the carried spend changing, or the debt moving by
 * more than 0.1 % (accrued interest alone moves it a little every slot).
 */
function positionMoved(shown: SolanaExistingPosition | undefined, now: SolanaExistingPosition | undefined): boolean {
  if (!shown || !now) return !!shown !== !!now;
  if (shown.collateralZecUnits !== now.collateralZecUnits) return true;
  const a = shown.liveGrant ?? null;
  const b = now.liveGrant ?? null;
  if (!a !== !b) return true;
  if (a && b && (a.repaySpentUnits !== b.repaySpentUnits || a.sellSpentUnits !== b.sellSpentUnits || a.sellZecPerPeriod !== b.sellZecPerPeriod)) return true;
  const d = shown.debtUsdcUnits > now.debtUsdcUnits ? shown.debtUsdcUnits - now.debtUsdcUnits : now.debtUsdcUnits - shown.debtUsdcUnits;
  return d * 1000n > (shown.debtUsdcUnits > 0n ? shown.debtUsdcUnits : 1n);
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
  // A live grant that forbids selling is the owner's earlier "no": keep it unless they change it in Advanced mode.
  const priorNoSell = existing?.liveGrant?.sellZecPerPeriod === 0n;
  const [step, setStep] = useState(0);
  const [ackBridged, setAckBridged] = useState(false);
  const [amount, setAmount] = useState("");
  const [entryHf, setEntryHf] = useState<number>(Number.POSITIVE_INFINITY);
  const [hfTouched, setHfTouched] = useState(false);
  const [ackHf, setAckHf] = useState(false);
  const [ackReview, setAckReview] = useState(false);
  // where the borrowed USDC goes (the cross-chain loop, D6); the default is to keep it on Solana
  const [loop, setLoop] = useState<LoopChoice>(DEFAULT_LOOP_CHOICE);
  const [ackLoop, setAckLoop] = useState(false);
  // Advanced mode's one extra decision inside the grant; Simple mode takes Oilskin's default whatever was chosen before the switch
  const { mode: productMode } = useMode();
  const [keeperMaySellChoice, setKeeperMaySell] = useState(true);
  useEffect(() => {
    if (priorNoSell) setKeeperMaySell(false);
  }, [priorNoSell]);
  const keeperMaySell = productMode === "advanced" ? keeperMaySellChoice : !priorNoSell;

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
  const steps = plan ? openSteps(plan, { accountExists: position?.exists ?? false, keeperConfigured: s.keeperConfigured, keeperMaySell, existing }) : [];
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
    : step === 2 ? !!plan && (!needsHfAcknowledgment(hf) || ackHf)
    : step === 3 ? loopPlan !== null && (loopPlan.kind === "keep" || (ackLoop && loopPlan.allowed))
    : step === 4 ? ackReview && view.allowed && viewOk && positionProblem === null
    : false;

  const run = async (emit: SolanaEmit): Promise<string[]> => {
    if (!plan || !s.publicKey || !wallet.sendTransaction) throw new Error("no wallet");
    if (!viewOk) throw new Error(SOLANA_STALE_VIEW_WORDS);
    if (positionProblem !== null) throw new Error(positionProblem);
    const programId = new PublicKey(SOLANA_ENV.programId);
    const slot = await connection.getSlot("confirmed");
    const nowS = (await connection.getBlockTime(slot)) ?? Math.floor(Date.now() / 1000);
    // Size from the position as it is NOW, not as the review step read it; if it moved in a way the review did not
    // show (another tab's open, a keeper action, a revoke), refuse before any prompt and re-read (RT-20261124-21).
    const fresh = await readSolanaPosition(connection, programId, s.publicKey, s.keeperConfigured ? new PublicKey(SOLANA_ENV.keeper) : null);
    const freshExisting = existingFromPosition(fresh, nowS);
    // RT-20261124-27: both reserves' Kamino farms, read at signing; the open passes them and creates a missing user state.
    const farms = await readObligationFarms(connection, obligationPda(accountPda(programId, s.publicKey)));
    // RT-20261127-2: both reserves' price oracles, read at signing (a feed Kamino moved is followed, never pinned).
    const oracles = await readReserveOracles(connection);
    if (positionMoved(existing, freshExisting)) {
      refetchPosition();
      throw new Error("Your position on Solana changed since this page read it, so the keeper's permission shown here is out of date. Nothing was signed. Review it again.");
    }
    return runSolanaOpen({
      conn: connection,
      wallet: { publicKey: s.publicKey, sendTransaction: (tx, c) => wallet.sendTransaction(tx, c) },
      programId,
      account: accountPda(programId, s.publicKey),
      keeper: s.keeperConfigured ? new PublicKey(SOLANA_ENV.keeper) : null,
      plan,
      accountExists: fresh.exists,
      existing: freshExisting,
      farms,
      oracles,
      nowS,
      grantChoice: { keeperMaySell },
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
        {step === 2 && plan && bounds && <HfStep plan={plan} bounds={bounds} view={view} entryHf={hf} onChange={onHf} acknowledged={ackHf} onAcknowledge={setAckHf} keeperProtection={s.keeperConfigured} />}
        {step === 3 && plan && loopPlan && <DeployStep plan={plan} forecast={loopForecast} loading={loopLoading} choice={loop} loop={loopPlan} onChoice={onLoop} acknowledged={ackLoop} onAcknowledge={setAckLoop} />}
        {step === 4 && plan && <SolanaReviewStep plan={plan} view={view} steps={steps} loop={loopPlan} acknowledged={ackReview} onAcknowledge={setAckReview} mode={s.mode} productMode={productMode} keeperMaySell={keeperMaySell} onKeeperMaySell={setKeeperMaySell} />}
        {step === 5 && plan && <SolanaSignStep riskLine={liquidationRisk(plan)} steps={steps} afterwards={loopPlan ? crossingSteps(loopPlan) : []} mode={s.mode} run={run} />}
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
