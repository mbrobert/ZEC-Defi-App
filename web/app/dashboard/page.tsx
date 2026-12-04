"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import type { Address } from "viem";
import { usePublicClient, useSignTypedData, useWriteContract } from "wagmi";
import { feeBreakdown, shortAddress, type CollateralSymbol, ladderForRecorded } from "@zyo/shared";
import { BASE_CHAIN, BASE_TOKENS, CHAIN_ID } from "@/lib/chain";
import { useAccountRead, useDeployment, useIndexed, useKeeperGrant, useMarket, usePendingVenues, useRetiredKeeperGrants, useSession, useSigningOff } from "@/lib/hooks";
import { useMode } from "@/lib/mode";
import { DEMO_ACCOUNT, DEMO_ACCOUNT_STATE, DEMO_SNAPSHOT_AT } from "@/lib/demo";
import { accountHf, collateralTotals, currentLtvBps, hfBand, liveLiquidationPrice } from "@/lib/math";
import { chainRowsToShow, fromDemo, lpUnreadableNote, mergePositions, type PositionView } from "@/lib/positions";
import { buildClaimPlan, buildGrantPlan, buildHoldClosePlan, buildKeeperAssetPlan, buildRevokeAllPlan, holdClosableAssets, lpCloseCollateral, buildUnwindPlan, deadlineFromNow, DEFAULT_BAND_TOLERANCE_BPS, type HoldCloseInput, type PlannedCall, type UnwindPlanInput, type QuotedSwap } from "@/lib/plan";
import { quoteErrorView, quoteUnwindSwap } from "@/lib/quote";
import type { PositionView as UnwindPosition } from "@/lib/positions";
import { cbZecCapNeeded, cbZecGrantPriceUsd, grantCapPrices, decideUnwindWithdraw, grantLineCaps, grantPoolTokenPricing, grantTokenLimits, lpVenueFor, poolImpliedUsdPrices, quoteBand, runClaim, runGrant, runHoldClose, runKeeperAsset, runRevokeAll, runUnwind, type Emit, type RunContext, type UnwindWithdrawDecision } from "@/lib/execute";
import { cbzecPins } from "@/lib/env";
import { fmtAgo, fmtAmount, fmtHf, fmtPct, fmtUsd, fmtUsd0 } from "@/lib/format";
import StatTile from "@/components/StatTile";
import HealthBand from "@/components/HealthBand";
import NotifyBanner from "@/components/NotifyBanner";
import PositionCard from "@/components/PositionCard";
import ActivityRail from "@/components/ActivityRail";
import { BlurFade } from "@/components/magicui/BlurFade";
import Disclosures from "@/components/Disclosures";
import Chip from "@/components/Chip";
import SignStep from "@/components/wizard/SignStep";
import KeeperPanel from "@/components/KeeperPanel";
import { grantDebtUsd, grantSizingComplete, mergeGrantLines, sizingBasisOf, sizingChanged } from "@/lib/keeper";
import { BASE_STALE_MARKET_WORDS, canSignWithMarketSource } from "@/lib/solana/sign-gate";
import { collateralPriceUsd, debtSumUnproven, readExitVenues, readHoldCloseNeeds, readKeeperGrant, readKeeperListSince, readKeeperPaused, type KeeperListSince } from "@/lib/reads";
import { readCbZecExit } from "@/lib/cbzec";
import ZecExitStep from "@/components/ZecExitStep";
import { runBaseExit } from "@/lib/exit";

const ACTION_TITLE = { claim: "Claim rewards", unwind: "Close position", "hold-close": "Close the loan", grant: "Keeper protection", revoke: "Revoke every permission", "keeper-asset": "Keep the keeper on this collateral" } as const;
const ACTION_DONE_TITLE = { claim: "Rewards sent to your wallet", unwind: "Position closed", "hold-close": "Loan closed", grant: "Keeper protection granted", revoke: "Every permission revoked", "keeper-asset": "The keeper may act on this collateral again" } as const;
// FS-2: the Close that kept the collateral (the chain refused to return it in the same transaction).
const UNWIND_DONE_KEPT =
  "The LP position was closed and what it returned went to your loan. No collateral was withdrawn: it stays at the lending venue, backing whatever is still owed.";
const ACTION_DONE_BODY = {
  claim: "The rewards were collected, the performance fee came off, and the rest went to your wallet. If a reward still shows, claim again.",
  unwind: "The LP position was closed, the loan repaid in full and your collateral returned to your Oilskin account (not your wallet).",
  "hold-close": "The loan was repaid and the collateral moved to your wallet, with any USDC left over. If the last step failed, your loan stays repaid and the coins wait in your Oilskin account: keep this panel open and press Try again — with nothing owed it only moves them.",
  grant: "The keeper may now reduce or close your positions, within the daily budgets shown, until the expiry shown. You can revoke it at any time.",
  revoke: "Every permission is cancelled. Nobody but your wallet can act on your account, so nobody will act for you if your health factor falls.",
  "keeper-asset": "The keeper may repay, de-risk or close on this collateral again, running only the lending contracts you read. If the registry changes them again, it stops until you allow it again.",
} as const;

type Action =
  | { kind: "claim" | "unwind"; position: PositionView; collateral?: undefined }
  | { kind: "grant" | "revoke"; position?: undefined; collateral?: undefined }
  /** Next up 1b: close a borrow-only loan (no LP) for one collateral asset. */
  | { kind: "hold-close"; position?: undefined; collateral: CollateralSymbol }
  /** Next up 44: allow the keeper on a collateral again, bound to the lending contracts read and shown. */
  | { kind: "keeper-asset"; position?: undefined; collateral: CollateralSymbol; venues: Address[]; since: KeeperListSince }
  | null;

export default function DashboardPage() {
  const s = useSession();
  const { mode } = useMode();
  const { market, source } = useMarket();
  const { deployment } = useDeployment();
  const offReason = useSigningOff();
  const { account, loading, refetch, error: accountUnread } = useAccountRead(market);
  const indexed = useIndexed(s.mode === "live" ? s.address : undefined, s.mode === "live");
  const [action, setAction] = useState<Action>(null);
  // Door 1 is offered only after a FINISHED unwind (Next up 20); a new action starts it closed again.
  const [unwindDone, setUnwindDone] = useState(false);
  useEffect(() => setUnwindDone(false), [action]);
  const [lastQuote, setLastQuote] = useState<QuotedSwap | null>(null);
  const [quoteError, setQuoteError] = useState<{ text: string; retryable: boolean } | null>(null);
  // FS-2: the chain's answer to "may this Close return the collateral?", fetched with the quote.
  const [withdrawDecision, setWithdrawDecision] = useState<UnwindWithdrawDecision | null>(null);
  // Bumped by "Quote again" and by runUnwind when the chain's answer changed at sign time.
  const [quoteAttempt, setQuoteAttempt] = useState(0);
  const { grant, refetch: refetchGrant } = useKeeperGrant(s.mode === "demo" ? DEMO_ACCOUNT : (account?.account ?? null), deployment);
  const pendingChanges = usePendingVenues(deployment);
  const retired = useRetiredKeeperGrants(s.mode === "live" && account?.deployed ? account.account : null, deployment);
  const pendingVenues = pendingChanges.venues;
  const [keeperAssetError, setKeeperAssetError] = useState<string | null>(null);
  /** Review of Next up 44: per held collateral, whether the router would refuse the keeper there (null = unknown). */
  const [keeperPaused, setKeeperPaused] = useState<Record<string, boolean | null>>({});
  const publicClient = usePublicClient({ chainId: CHAIN_ID });
  const { writeContractAsync } = useWriteContract();
  const { signTypedDataAsync } = useSignTypedData();

  // ---- Assemble the view: demo state or chain (+ cache) ----
  const view = useMemo(() => {
    if (s.mode === "demo") {
      const holdings = DEMO_ACCOUNT_STATE.collateral.map((c) => {
        const r = market.reserves[c.symbol]!;
        return { symbol: c.symbol as CollateralSymbol, amount: c.amount, usd: c.amount * r.priceUsd, ltBps: r.liquidationThresholdBps, priceUsd: r.priceUsd, venue: null, venueKind: "aave" as const };
      });
      const collateralUsd = holdings.reduce((a, h) => a + h.usd, 0);
      const debtUsd = DEMO_ACCOUNT_STATE.debtUsdc;
      const ltBps = holdings.length ? Math.round(holdings.reduce((a, h) => a + h.ltBps * h.usd, 0) / collateralUsd) : 0;
      const hf = debtUsd > 0 ? ((collateralUsd * ltBps) / 10_000) / debtUsd : Number.POSITIVE_INFINITY;
      return {
        accountAddr: DEMO_ACCOUNT as Address,
        deployed: true,
        holdings,
        collateralUsd,
        debtUsd,
        ltBps,
        hf: hf as number | null,
        hasDebt: debtUsd > 0,
        accountUsdc: 0,
        positions: DEMO_ACCOUNT_STATE.positions.map(fromDemo),
        activity: DEMO_ACCOUNT_STATE.activity,
        readAt: market.readAt,
        dataSource: "demo" as const,
        venues: null,
        unpriced: [] as string[],
      };
    }
    // One row per holding, whichever venue holds it: the Aave pool's rows carry the market read's
    // threshold; a row from another venue (the Morpho venue after acceptVenue) carries the threshold
    // that venue reports live — its LLTV (audit wave 2, M-HIGH-2).
    const holdings = (account?.collateral ?? []).map((c) => ({
      symbol: c.symbol,
      amount: c.amount,
      usd: c.usd,
      ltBps: c.liquidationThresholdBps ?? market.reserves[c.symbol]?.liquidationThresholdBps ?? 0,
      // cbZEC is priced by Chainlink ZEC/USD, not by an Aave reserve it does not have (Next up 1b).
      priceUsd: collateralPriceUsd(market, c.symbol),
      venue: c.venue ?? null,
      venueKind: c.venueKind ?? ("aave" as const),
    }));
    const venueAware = !!account?.venues;
    // Next up 143 (review of ebfaf1c): an unpriced holding is named, not summed as NaN.
    const totals = collateralTotals(holdings);
    const collateralUsd = venueAware ? totals.collateralUsd : (account?.aave?.totalCollateralUsd ?? 0);
    // Debt: the Aave pool's own total plus whatever the other venues report owed, at the USDC price the market read carries.
    const debtUsd = (account?.aave?.totalDebtUsd ?? 0) + (account?.venues?.otherDebtUsdc ?? 0) * (market.reserves.USDC?.priceUsd ?? 1);
    const ltBps = venueAware && collateralUsd > 0 ? totals.ltBps : (account?.aave?.currentLiquidationThresholdBps ?? 0);
    return {
      accountAddr: account?.account ?? null,
      deployed: !!account?.deployed,
      holdings,
      collateralUsd,
      debtUsd,
      ltBps,
      unpriced: venueAware ? totals.unpriced : [],
      // null = unreadable (no account read, the Aave leg failed, or a venue the registry names could not
      // be read); never +∞ (audit wave 2, N-MED-2). With the registry known this is the WORST venue's HF.
      hf: accountHf(account),
      venues: account?.venues ?? null,
      accountUsdc: account ? Number(account.accountUsdc) / 10 ** BASE_TOKENS.USDC.decimals : 0,
      // Slice A (RISKS §12): a refused `positionsOf` is UNREADABLE — cache rows may show, labelled
      // as cache, and the page says why; it never says "No LP positions". Next up 35: when only some detail rows
      // did not come back, the rows that read stay chain rows (chainRowsToShow).
      positions: mergePositions(chainRowsToShow(account), indexed),
      lpUnreadable: account?.lpUnreadable ?? null,
      lpDetailUnread: account?.lpDetailUnread ?? [],
      lpDirectOverflow: account?.lpDirectOverflow ?? null,
      // Slice C (RISKS §8): "no debt" is decided by the shared dust threshold on the USDC amounts the
      // read returned, never by a USD figure being exactly zero.
      hasDebt: account ? !account.debtIsDust && debtUsd > 0 : debtUsd > 0,
      activity: indexed?.activity ?? [],
      readAt: account?.readAt ?? "",
      dataSource: account ? ("chain" as const) : indexed ? ("cache" as const) : ("chain" as const),
    };
  }, [s.mode, market, account, indexed]);

  // The liquidation price is read off a holding that has a price (Next up 143, review of ebfaf1c).
  const primary = view.holdings.find((h) => Number.isFinite(h.usd) && Number.isFinite(h.priceUsd)) ?? view.holdings[0];
  const liqPrice = primary ? liveLiquidationPrice(view.collateralUsd, view.debtUsd, view.ltBps, primary.priceUsd) : 0;
  const lpValue = view.positions.reduce((a, p) => a + (p.valueUsd ?? 0), 0);
  const claimableGross = view.positions.reduce((a, p) => a + (p.accruedRewardsUsd ?? 0), 0);
  const claimable = feeBreakdown(claimableGross);
  const netValue = view.collateralUsd + lpValue + view.accountUsdc - view.debtUsd;
  // The position's ladder (A4, BUILD-PLAN D7): derived from the entry HF the router recorded at the
  // open — the same `ladderFor` the keeper runs — and the floor's when nothing is recorded, said.
  const recordedEntryHf = s.mode === "demo" ? DEMO_ACCOUNT_STATE.entryHf : (account?.entryHf ?? null);
  const { ladder, derived: ladderDerived } = ladderForRecorded(recordedEntryHf);
  const ladderNote = ladderDerived
    ? `derived from this position's recorded entry health factor ${recordedEntryHf!.toFixed(2)}`
    : s.mode === "demo" || !account
      ? "the floor's ladder"
      : account.entryHfStatus === "none"
        ? "no entry health factor is recorded for this account (opened before the record existed), so the keeper runs the floor's ladder"
        : account.entryHfStatus === "unreadable"
          ? "the router did not answer the entry-HF read; the floor's ladder is shown"
          : "no deployment configured; the floor's ladder is shown";
  const band = hfBand(view.hf, ladder);
  const ltvBps = currentLtvBps(view.collateralUsd, view.debtUsd);
  // Next up 144: while a venue that has not proven its lender owes, the summed debt may count the pool twice.
  const debtUnproven = debtSumUnproven(view.venues);
  // Audit wave 2, M-HIGH-2: this page and the keeper read every venue the registry names through
  // ICollateralVenue. An asset on a venue that does not answer it is invisible to both, so say so
  // and offer no keeper grant for it.
  const unsupportedVenues = deployment?.unsupportedVenues ?? [];
  const venueSupported = !primary || !unsupportedVenues.includes(primary.symbol);
  // Every token the account's LP positions can pay out on close — what the keeper's grant must budget.
  const livePoolSymbols = [...new Set(view.positions.flatMap((p) => (p.pool ? [p.pool.token0, p.pool.token1] : [])))];
  const livePoolTokens = livePoolSymbols.flatMap((sym) => {
    const t = (BASE_TOKENS as Record<string, { address: Address } | undefined>)[sym];
    return t ? [{ address: t.address, symbol: sym }] : [];
  });
  // Review of Next up 45: a read that FAILED is not an empty account — never "No positions yet." over a live loan.
  const unread = s.mode === "live" && !loading && !account && accountUnread;
  const empty = s.mode === "live" && !loading && !unread && (!account || !account.deployed);
  // Demo mode pins "now" to the snapshot so the grant's remaining days never drift.
  const nowSeconds = s.mode === "demo" ? Math.floor(Date.parse(DEMO_SNAPSHOT_AT) / 1000) : Math.floor(Date.now() / 1000);
  const heldSymbols = [...new Set(view.holdings.map((h) => h.symbol))].join(",");
  // Review of 443edd8: the largest collateral BY VALUE (summed per symbol across venues) — the one the keeper names.
  const largestCollateral = (() => {
    const by = new Map<string, number>();
    for (const h of view.holdings) by.set(h.symbol, (by.get(h.symbol) ?? 0) + (Number.isFinite(h.usd) ? h.usd : 0));
    let best: string | null = null;
    for (const [sym, usd] of by) if (best === null || usd > (by.get(best) ?? 0)) best = sym;
    return best;
  })();
  useEffect(() => {
    // Review of Next up 44: after a lending-contract change the keeper is paused on that collateral until the owner
    // allows it again — the page asks the chain, so a paused keeper is never shown as protecting.
    if (s.mode !== "live" || !publicClient || !deployment || deployment.demo || !deployment.keeper || !view.accountAddr || !grant?.active || !heldSymbols) {
      setKeeperPaused({});
      return;
    }
    let current = true;
    const syms = heldSymbols.split(",") as CollateralSymbol[];
    Promise.all(
      syms.map((sym) =>
        readKeeperPaused(publicClient as never, { account: view.accountAddr!, keeper: deployment.keeper!, router: deployment.router, asset: BASE_TOKENS[sym].address as Address, nowS: Math.floor(Date.now() / 1000) }).catch(() => null),
      ),
    ).then((r) => current && setKeeperPaused(Object.fromEntries(syms.map((sym, n) => [sym, r[n]!]))));
    return () => {
      current = false;
    };
  }, [s.mode, publicClient, deployment, view.accountAddr, grant?.active, heldSymbols, action]);

  // The unwind's inputs, built in one place for the plan shown, the prefetch and the run (they used to
  // differ: the run carried no withdrawRefusedReason).
  // The LP Close's collateral: the first holding that can back an LP (a cbZEC loan opens as hold or spot only, so it
  // never does). It used to be holdings[0], which in a mixed account could be the wrong asset (Next up 1b).
  const lpPick = lpCloseCollateral(view.holdings);
  const lpCollateral: CollateralSymbol = lpPick.collateral ?? "cbBTC";
  const unwindInputFor = (p: UnwindPosition): Omit<UnwindPlanInput, "quote" | "withdrawCollateral" | "withdrawKeptReason"> => ({
    account: view.accountAddr,
    positionIds: p.positionId !== undefined ? [p.positionId] : [],
    collateral: lpCollateral,
    deployment,
    deadline: deadlineFromNow(),
    bandToleranceBps: DEFAULT_BAND_TOLERANCE_BPS,
    positionVenue: p.venue,
    earlyPenalty: p.earlyPenalty ?? null,
    // How many lending venues hold the collateral right now: one Close returns it from all of
    // them (RISKS §8 "two-book Close", 2026-09-11), and the plain sentence says so when > 1.
    collateralPlaces: new Set((account?.collateral ?? []).filter((c) => c.symbol === lpCollateral).map((c) => (c.venueKind === "other" ? (c.venue ?? "other") : "aave"))).size || 1,
    poolLabel: p.pool ? `${p.pool.token0}/${p.pool.token1}` : "the position",
    // RISKS §8 residual (b): collateral does not leave a venue whose price is disputed; such a Close
    // repays without withdrawing (decideUnwindWithdraw), and says why.
    withdrawRefusedReason: view.venues?.venues.filter((v) => v.assets.includes(lpCollateral)).map((v) => v.priceDisagreement).filter((r): r is string => typeof r === "string").join("; ") || null,
    // Review of 1b, M3: an LP that backs no Base loan repays nothing; an ambiguous one is not signed.
    repayNothing: lpPick.collateral === null && lpPick.refused === null,
    collateralRefused: lpPick.refused,
  });

  // ---- Next up 1b: closing a borrow-only loan ----
  // A Close per borrow-only holding (founder, 2026-11-28: one per asset). With no LP open every holding is one; with
  // LPs open only cbZEC is (it never backs an LP), so an LP's collateral is closed with its LP.
  const holdClosable = holdClosableAssets(view.holdings, view.positions.length, s.mode === "live" && (!account || !!view.lpUnreadable || !!view.lpDirectOverflow));
  const [holdNeeds, setHoldNeeds] = useState<{ debtUnits: bigint; accountUsdc: bigint } | null>(null);
  const [holdWarnings, setHoldWarnings] = useState<string[]>([]);
  const [holdDecision, setHoldDecision] = useState<UnwindWithdrawDecision | null>(null);
  const [holdError, setHoldError] = useState<string | null>(null);
  const [holdRead, setHoldRead] = useState(0);
  useEffect(() => {
    setHoldNeeds(null);
    setHoldWarnings([]);
    setHoldError(null);
    if (action?.kind !== "hold-close" || s.mode !== "live" || !deployment || deployment.demo || !view.accountAddr || !publicClient) return;
    const collateral = action.collateral;
    let current = true;
    (async () => {
      const needs = await readHoldCloseNeeds(publicClient as never, deployment.registry, view.accountAddr!, collateral);
      const warnings = collateral === "cbZEC" ? (await readCbZecExit(publicClient as never, { registry: deployment.registry, pins: cbzecPins() })).warnings : [];
      if (!current) return;
      setHoldNeeds({ debtUnits: needs.debtUnits, accountUsdc: needs.accountUsdc });
      setHoldWarnings([...needs.warnings, ...warnings]);
    })().catch((e) => current && setHoldError(`What you owe could not be read, so the close cannot be signed yet: ${(e as Error).message}`));
    return () => {
      current = false;
    };
    // view.accountAddr and the client are stable for a session; the action and holdRead decide a re-read.
  }, [action, s.mode, deployment, holdRead, view.accountAddr]);
  useEffect(() => setHoldDecision(null), [action]);
  // Built ONCE per render state and handed to both the plan shown and the run (review of 1b, H1): what is signed is
  // what is drawn.
  const holdInput: HoldCloseInput | null = useMemo(() => (action?.kind === "hold-close" ? holdInputFor(action.collateral) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [action, view, deployment, holdNeeds, holdDecision, holdWarnings]);
  function holdInputFor(collateral: CollateralSymbol): HoldCloseInput {
    const h = view.holdings.find((x) => x.symbol === collateral);
    return {
      account: view.accountAddr,
      collateral,
      // Not signable until the debt and the account's USDC have been read exactly.
      deployment: holdNeeds ? deployment : null,
      venueName: collateral === "cbZEC" ? "Morpho Blue's cbZEC market" : h?.venueKind === "other" ? "the lending venue the registry names" : "Aave v3",
      debtUnits: holdNeeds?.debtUnits ?? 0n,
      accountUsdc: holdNeeds?.accountUsdc ?? 0n,
      withdrawCollateral: holdDecision ? holdDecision.withdraw : true,
      withdrawKeptReason: holdDecision && !holdDecision.withdraw ? holdDecision.reason : null,
      // D18 (founder, 2026-11-28): with nothing left owed a price the page could not read does not hold the close back.
      priceUnreadNote: h && !Number.isFinite(h.priceUsd) ? `The ${collateral} price could not be read just now; a close that leaves nothing owed does not need it.` : null,
      warnings: holdWarnings,
      deadline: deadlineFromNow(),
    };
  }

  // ---- Action plans (claim / unwind) ----
  const actionPlan: PlannedCall[] = useMemo(() => {
    if (!action) return [];
    if (action.kind === "grant") return buildGrantPlan({ deployment, account: view.accountAddr, collateral: primary?.symbol ?? "cbBTC", nowSeconds: Math.floor(Date.now() / 1000) });
    if (action.kind === "revoke") return buildRevokeAllPlan({ account: view.accountAddr, deployment });
    if (action.kind === "keeper-asset") return buildKeeperAssetPlan({ account: view.accountAddr, deployment, symbol: action.collateral, asset: BASE_TOKENS[action.collateral].address as Address, venues: action.venues, since: action.since });
    if (action.kind === "hold-close") return holdInput ? buildHoldClosePlan(holdInput) : [];
    const p = action.position!;
    const ids = p.positionId !== undefined ? [p.positionId] : [];
    const label = p.pool ? `${p.pool.token0}/${p.pool.token1}` : "the position";
    if (action.kind === "claim") {
      const tokens = [BASE_TOKENS.AERO, ...(p.pool ? [BASE_TOKENS[p.pool.token0 as keyof typeof BASE_TOKENS], BASE_TOKENS[p.pool.token1 as keyof typeof BASE_TOKENS]] : [])].filter(Boolean);
      return buildClaimPlan({
        account: view.accountAddr,
        positionIds: ids,
        sweepTokens: tokens.map((t) => ({ symbol: t.symbol, address: t.address })),
        deployment,
        deadline: deadlineFromNow(),
        bandToleranceBps: DEFAULT_BAND_TOLERANCE_BPS,
        poolLabel: label,
        venue: p.venue,
      });
    }
    return buildUnwindPlan({
      ...unwindInputFor(p),
      // The swap is quoted, and the withdrawal decided, by the effect below when the panel opens —
      // until then the plan says so and is NOT signable. There is no fallback minimum.
      quote: lastQuote,
      withdrawCollateral: withdrawDecision ? withdrawDecision.withdraw : true,
      withdrawKeptReason: withdrawDecision && !withdrawDecision.withdraw ? withdrawDecision.reason : null,
    });
    // unwindInputFor reads view, account, deployment and primary: all listed.
  }, [action, view, account, deployment, primary, lastQuote, withdrawDecision, holdInput]);

  const ctx = (): RunContext | null =>
    publicClient
      ? {
          wallet: {
            chainId: s.chainId,
            writeContract: (spec) => writeContractAsync({ address: spec.address, abi: spec.abi as never, functionName: spec.functionName, args: spec.args as never, chainId: CHAIN_ID }),
            signTypedData: (td) => signTypedDataAsync(td as never),
            waitForReceipt: async (hash) => ({ status: (await publicClient.waitForTransactionReceipt({ hash })).status }),
          },
          read: publicClient as never,
          gas: publicClient as never,
          owner: s.address,
          ethPriceUsd: market.reserves.WETH?.priceUsd ?? null,
          nowSeconds: () => Math.floor(Date.now() / 1000),
        }
      : null;

  // FS-1 (2026-11-23): the Close is signable only once a swap quote exists, and SignStep's Start stays
  // disabled until it is — so the quote must be fetched here, when the panel opens. It used to be fetched
  // only inside runUnwind, which only Start can reach: the live Close could never begin.
  // FS-2: the same pass asks the chain whether this Close may return the collateral (decideUnwindWithdraw),
  // so the plan states the answer before the button. runUnwind re-quotes and re-asks at sign time.
  useEffect(() => {
    setLastQuote(null);
    setWithdrawDecision(null);
    setQuoteError(null);
    if (action?.kind !== "unwind" || s.mode !== "live" || !deployment || deployment.demo) return;
    const p = action.position!;
    const c = ctx();
    if (!c || !p.enginePoolId || !p.pool?.poolAddress) return;
    const enginePoolId = p.enginePoolId;
    let current = true;
    (async () => {
      const quote = await quoteUnwindSwap({ read: c.read, deployment, poolAddress: p.pool!.poolAddress as Address, maxSlippageBps: DEFAULT_BAND_TOLERANCE_BPS });
      const band = await quoteBand(c.read, lpVenueFor(deployment, p.venue), enginePoolId, DEFAULT_BAND_TOLERANCE_BPS);
      const decision = await decideUnwindWithdraw(c, { ...unwindInputFor(p), quote }, band);
      if (!current) return;
      setWithdrawDecision(decision);
      setLastQuote(quote);
    })().catch((e) => {
      if (current) setQuoteError(quoteErrorView(e));
    });
    return () => {
      current = false;
    };
    // ctx and unwindInputFor are rebuilt every render from the values listed here.
  }, [action, s.mode, publicClient, deployment, quoteAttempt]);

  const runAction = async (emit: Emit) => {
    const c = ctx();
    if (!action || !c || !view.accountAddr || !deployment) return null;

    if (action.kind === "keeper-asset") {
      const hash = await runKeeperAsset(c, { account: view.accountAddr, router: deployment.router, registry: deployment.registry, asset: BASE_TOKENS[action.collateral].address as Address, shown: action.venues }, emit);
      return hash ? { account: view.accountAddr } : null;
    }
    if (action.kind === "revoke") {
      const hash = await runRevokeAll(c, view.accountAddr, emit);
      if (hash) {
        refetchGrant();
        retired.refetch();
      }
      return hash ? { account: view.accountAddr } : null;
    }
    if (action.kind === "grant") {
      const sym = primary?.symbol ?? "cbBTC";
      // Budgets are sized from prices: never from the bundled snapshot the market hook falls back to.
      if (!canSignWithMarketSource(source, s.mode)) {
        emit({ type: "blocked", step: 1, reason: `The keeper permission was not built, and nothing was signed: ${BASE_STALE_MARKET_WORDS}` });
        return null;
      }
      // FS-4: the same nullable debt read /new uses. A grant REPLACES the lines, so one sized from a debt read
      // as 0 (a failed Aave leg, an unanswered venue) would shrink the keeper's budget under the real loan.
      const debt = grantDebtUsd(account ?? null, market.reserves.USDC?.priceUsd ?? 1);
      if ("refused" in debt) {
        emit({ type: "blocked", step: 1, reason: `The keeper permission was not built, and nothing was signed: ${debt.refused}, so its daily budgets cannot be sized for your loan. Try again in a minute.` });
        return null;
      }
      if (account?.deployed && account.lpUnreadable) {
        emit({ type: "blocked", step: 1, reason: "The keeper permission was not built, and nothing was signed: your positions could not be read, so its budgets cannot be sized to cover them. Try again in a minute." });
        return null;
      }
      const r = market.reserves[sym];
      // The re-grant used to carry NO pool-token line, so an LP whose other leg is not the
      // collateral could never be closed by the keeper (audit wave 2, G-HIGH-1). Size every token
      // the account's live positions can pay out, each in its own units.
      let limits: ReturnType<typeof grantTokenLimits>;
      let implied: Awaited<ReturnType<typeof poolImpliedUsdPrices>> = {};
      let cbZecPrice: number | undefined;
      try {
        // A pool token Aave does not list (cbZEC) is sized at its pool's own USDC price (W3-MED-1).
        implied = await poolImpliedUsdPrices(
          c.read,
          view.positions.flatMap((p) => (p.pool?.poolAddress ? [{ poolAddress: p.pool.poolAddress as Address, token0: p.pool.token0, token1: p.pool.token1 }] : [])),
        );
        // cbZEC is not an Aave reserve: its line is priced at the LOWER of Morpho's oracle and the Aero pool's live
        // spot (founder answer e, 2026-11-27), the same as the open's grant on /new.
        // Also for the caps whenever cbZEC is held or carried in the live grant (review of b9c207c, G2): a carried
        // line with no cap is refused, so a mixed account could otherwise never re-grant. Required only for cbZEC.
        let collateralPriceUsd = r?.priceUsd ?? NaN;
        if (cbZecCapNeeded({ collateral: sym, held: (account?.collateral ?? []).map((h) => h.symbol as string), liveTokens: (grant?.tokens ?? []).map((t) => t.token) })) {
          const p = await cbZecGrantPriceUsd(c.read, { registry: deployment.registry, pins: cbzecPins(), zecUsd: market.zecUsdAgreed ?? null });
          if (p instanceof Error) {
            if (sym === "cbZEC") throw p;
          } else {
            cbZecPrice = p;
            if (sym === "cbZEC") collateralPriceUsd = p;
          }
        }
        limits = grantTokenLimits(debt.usd, { address: BASE_TOKENS[sym].address, symbol: sym, decimals: BASE_TOKENS[sym].decimals, priceUsd: collateralPriceUsd }, grantPoolTokenPricing(livePoolSymbols.filter((t) => t in BASE_TOKENS), market, implied));
      } catch (e) {
        emit({ type: "blocked", step: 1, reason: `The keeper permission was not built: ${(e as Error).message}` });
        return null;
      }
      // account.grant deletes every line it is not given: read the live grant IN FULL and carry forward every
      // line this sizing does not list (another position's leg), or refuse — never re-grant on a partial read.
      let live: Awaited<ReturnType<typeof readKeeperGrant>> = null;
      try {
        live = deployment.keeper ? await readKeeperGrant(c.read, view.accountAddr, deployment.keeper, deployment.router) : null;
      } catch {
        live = null;
      }
      if (account?.deployed && (!live || live.complete === false)) {
        emit({ type: "blocked", step: 1, reason: "The keeper permission was not built, and nothing was signed: your current permission could not be read in full, so a new one could delete budgets it holds. Try again in a minute." });
        return null;
      }
      // Next up 130: `account.grant` replaces every line and this sizing came from the page's read (up to 30 s old). A
      // position or a borrow that appeared since (another tab) would lose or shrink its line: re-read and compare.
      // Also for a page that read "no account yet": another tab may have created it since (review of 130), and the
      // checks above that key on `deployed` were then skipped — the `deployed` change refuses here.
      if (account) {
        const then = sizingBasisOf(account);
        let fresh: Awaited<ReturnType<typeof refetch>>["data"] = null;
        try {
          fresh = (await refetch()).data ?? null;
        } catch {
          fresh = null;
        }
        const nowBasis = sizingBasisOf(fresh);
        if (!then || !nowBasis) {
          emit({ type: "blocked", step: 1, reason: "The keeper permission was not built, and nothing was signed: your account could not be re-read just now, so a new permission could drop a budget another position needs. Try again in a minute." });
          return null;
        }
        const changed = sizingChanged(then, nowBasis);
        if (changed) {
          emit({ type: "blocked", step: 1, reason: `The keeper permission was not built, and nothing was signed: ${changed} (another tab?). The page has re-read your account; review and try again.` });
          return null;
        }
      }
      const nowS = Math.floor(Date.now() / 1000);
      // A live line no listed position needs is dropped only when the chain read is whole and every chain row's pool
      // is known (Next up 35): never from pools the indexer cache filled in, never with a direct list cut off.
      const sizedAll = grantSizingComplete(account ?? null);
      // Next up 13: a carried live line is the read RPC's answer — checked against what this app would ever set.
      const caps = grantLineCaps(debt.usd, grantCapPrices({ implied, market, cbZecPrice }));
      const merged = mergeGrantLines(limits, live && live.active && live.expiry > nowS ? live.tokens : [], !sizedAll, caps);
      if (merged instanceof Error) {
        emit({ type: "blocked", step: 1, reason: `The keeper permission was not built, and nothing was signed: ${merged.message}.` });
        return null;
      }
      const hash = await runGrant(c, { account: view.accountAddr, deployment, tokenLimits: merged }, emit);
      if (hash) refetchGrant();
      return hash ? { account: view.accountAddr } : null;
    }

    if (action.kind === "hold-close") {
      const collateral = action.collateral;
      if (!holdInput) return null;
      const hash = await runHoldClose(
        c,
        holdInput,
        () => readHoldCloseNeeds(c.read, deployment.registry, view.accountAddr!, collateral),
        emit,
        // The chain's answer changed at the click: re-read and redraw, sign nothing more.
        (d) => ("refresh" in d ? setHoldRead((n) => n + 1) : setHoldDecision(d)),
      );
      if (hash) refetch();
      return hash ? { account: view.accountAddr } : null;
    }
    const p = action.position!;
    const ids = p.positionId !== undefined ? [p.positionId] : [];
    if (action.kind === "claim") {
      const tokens = [BASE_TOKENS.AERO, ...(p.pool ? [BASE_TOKENS[p.pool.token0 as keyof typeof BASE_TOKENS], BASE_TOKENS[p.pool.token1 as keyof typeof BASE_TOKENS]] : [])].filter(Boolean);
      const hash = await runClaim(
        c,
        {
          account: view.accountAddr,
          positionIds: ids,
          sweepTokens: tokens.map((t) => ({ symbol: t.symbol, address: t.address })),
          deployment,
          deadline: deadlineFromNow(),
          bandToleranceBps: DEFAULT_BAND_TOLERANCE_BPS,
          poolLabel: p.pool ? `${p.pool.token0}/${p.pool.token1}` : undefined,
          venue: p.venue,
        },
        p.enginePoolId ?? null,
        emit,
      );
      if (hash) refetch();
      return hash ? { account: view.accountAddr } : null;
    }
    if (!p.enginePoolId || !p.pool?.poolAddress) return null;
    const hash = await runUnwind(
      c,
      { ...unwindInputFor(p), withdrawCollateral: withdrawDecision ? withdrawDecision.withdraw : true },
      { enginePoolId: p.enginePoolId, poolAddress: p.pool.poolAddress as Address, venue: p.venue },
      emit,
      // The chain's answer changed between the plan and the signature: refresh the plan, sign nothing.
      () => setQuoteAttempt((n) => n + 1),
    );
    if (hash) refetch();
    return hash ? { account: view.accountAddr } : null;
  };

  return (
    <div className="space-y-5">
      {/* One staged arrival — header, then the four tiles — the same Blur Fade the home hero uses. */}
      <BlurFade className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-[22px]">{s.mode === "demo" ? "Demo dashboard" : "Your positions"}</h1>
          <div className="mono mt-1 flex flex-wrap items-center gap-2 text-oil-ink3">
            <span>
              wallet <span className="text-oil-ink2">{shortAddress(s.address)}</span>
            </span>
            {view.accountAddr && (
              <span>
                · account{" "}
                <a className="text-brass" href={`${BASE_CHAIN.explorerUrl}/address/${view.accountAddr}`} target="_blank" rel="noreferrer" data-testid="account-link">
                  {shortAddress(view.accountAddr)}
                </a>
              </span>
            )}
            {s.mode === "demo" && <Chip kind="mute">demo</Chip>}
            {s.mode === "live" && <Chip kind={view.dataSource === "chain" ? "good" : "info"}>{view.dataSource === "chain" ? "from chain" : "indexer cache"}</Chip>}
            {view.readAt && <span>· {loading ? "refreshing…" : s.mode === "demo" ? `snapshot ${view.readAt.slice(0, 10)}` : fmtAgo(view.readAt)}</span>}
          </div>
        </div>
        <Link href="/borrow" className="btn-ghost">
          New position
        </Link>
      </BlurFade>

      {unsupportedVenues.length > 0 && (
        <div className="note note-crit" role="alert" data-testid="unsupported-venue">
          <b className="text-oil-ink">This app cannot see positions on the current lending contract for {unsupportedVenues.join(", ")}.</b> A position there does not appear here, no rung fires for it, and no keeper permission protects it. Do not open a new one against {unsupportedVenues.join(" or ")} from this app; you can still repay or close from your own account.
        </div>
      )}

      {(retired.live.length > 0 || retired.unread.length > 0 || retired.malformed.length > 0) && (
        <div className="note note-crit" role="alert" data-testid="retired-keeper-grant">
          {retired.live.length > 0 ? (
            <>
              <b className="text-oil-ink">Your account still gives a keeper permission to a key Oilskin has retired:</b>{" "}
              {retired.live.map((r) => `${r.keeper.slice(0, 6)}…${r.keeper.slice(-4)} until ${new Date(r.expiry * 1000).toISOString().slice(0, 10)}`).join("; ")}. Whoever holds that key can still act on your positions within its daily limits until then.
              The way to end it is to revoke all keeper permissions (one transaction), then give the current keeper permission again.
            </>
          ) : (
            <b className="text-oil-ink">Whether your account still gives a keeper permission to a key Oilskin has retired could not be fully read just now.</b>
          )}{" "}
          {retired.unread.length > 0 ? `Not read: ${retired.unread.map((k) => `${k.slice(0, 6)}…${k.slice(-4)}`).join(", ")}. ` : ""}
          {retired.malformed.length > 0 ? "This site's list of retired keeper keys has an entry it could not read, so the list may be incomplete. " : ""}
          {s.mode === "live" && (
            <button className="btn btn-ghost mt-2" data-testid="retired-keeper-revoke" onClick={() => setAction({ kind: "revoke" })}>
              Revoke all keeper permissions
            </button>
          )}
        </div>
      )}

      {pendingChanges.unread.length > 0 && (
        <div className="note note-warn" role="alert" data-testid="pending-venue-unread">
          <b className="text-oil-ink">Whether a lending contract change is announced for {pendingChanges.unread.join(", ")} could not be read just now.</b>{" "}
          This page cannot say that none is. The registry owner can replace the lending contract behind a collateral after a public delay; this warning is how you hear of it here. Try again in a minute.
        </div>
      )}

      {pendingChanges.removals.length > 0 && (
        <div className="note note-warn" role="alert" data-testid="pending-venue-removal">
          <b className="text-oil-ink">The registry owner has announced that a previous lending contract will be dropped:</b>{" "}
          {pendingChanges.removals.map((r) => `${r.asset}'s ${r.venue.slice(0, 6)}…${r.venue.slice(-4)} ${r.dormant ? "(dormant: it is the current lending contract, so it cannot be dropped yet; if a later change makes it a previous one, the registry restarts the full delay and the new date shows here)" : `on ${new Date(r.eta * 1000).toISOString().slice(0, 10)}`}`).join("; ")}. Once that takes effect, this app and the keeper stop reading that contract: collateral or debt still on it is no longer shown here, counted in your health factor or protected by the keeper, and the router&rsquo;s close no longer reaches it. If you hold anything there, repay and close it before then; you can still reach that contract from your own account afterwards.
        </div>
      )}

      {pendingVenues.length > 0 && (
        <div className="note note-warn" role="alert" data-testid="pending-venue">
          <b className="text-oil-ink">A lending contract change has been announced:</b>{" "}
          {pendingVenues.map((p) => `${p.asset} to ${p.proposedVenue.slice(0, 6)}…${p.proposedVenue.slice(-4)} on ${new Date(p.eta * 1000).toISOString().slice(0, 10)}`).join("; ")}. {pendingVenues.some((p) => p.currentVenue && p.proposedVenue.toLowerCase() === p.currentVenue.toLowerCase()) ? " (A change of price feed only keeps the same lending contract and does not pause the keeper.)" : ""}{" "}If you do not want to be in a new contract, close the position before then. Once a contract change takes effect, the keeper stops acting through that collateral until you allow it again below, after reading every contract it would run — and while it is your largest collateral, the keeper does not protect this account at all until then.
        </div>
      )}

      {unread ? (
        <div className="card note-warn p-10 text-center" role="alert" data-testid="account-unread">
          <p>Your Oilskin account could not be read just now, so your positions are not shown until it is. Try again in a minute.</p>
        </div>
      ) : empty ? (
        <div className="card p-10 text-center">
          <p className="text-oil-ink2">No positions yet.</p>
          <Link href="/borrow" className="btn-brass mt-4 inline-flex">
            Borrow
          </Link>
        </div>
      ) : (
        <>
          <NotifyBanner hf={view.hf} collateral={primary?.symbol ?? "your collateral"} ladder={ladder} />

          <BlurFade delay={0.12} className="grid grid-cols-2 gap-2.5 sm:gap-3.5 lg:grid-cols-4">
            {debtUnproven ? (
              <StatTile label="Value" value="unreadable" sub="the debt is unproven" tone="warn" hint={debtUnproven} testId="tile-net" />
            ) : (
              <StatTile label="Value" value={fmtUsd0(netValue)} sub={`after ${fmtUsd0(view.debtUsd)} debt`} hint={`Collateral ${fmtUsd0(view.collateralUsd)} + LP ${fmtUsd0(lpValue)}${view.accountUsdc > 0 ? ` + USDC ${fmtUsd0(view.accountUsdc)}` : ""} − debt ${fmtUsd0(view.debtUsd)}. What a full close returns before exit costs.`} testId="tile-net" />
            )}
            <StatTile label="Health factor" value={fmtHf(view.hf)} sub={band.label} tone={band.kind} hint="Read from every lending venue the registry names for your collateral; the worst is shown. Liquidation at 1.0." testId="tile-hf" />
            {debtUnproven ? (
              <StatTile label="Borrowed" value="unreadable" sub="a venue did not say which lender it uses" tone="warn" hint={debtUnproven} testId="tile-debt" />
            ) : (
              <StatTile label="Borrowed" value={`${fmtUsd0(view.debtUsd)}`} sub={view.hasDebt ? `${fmtPct(ltvBps / 100, 1)} of collateral · ${fmtPct(market.usdcBorrowAprPct)}` : "no debt"} hint="USDC, at a variable rate." testId="tile-debt" />
            )}
            <StatTile label="Rewards" value={fmtUsd(claimable.net)} sub="after fee" hint={`${fmtUsd(claimable.gross)} accrued − ${fmtUsd(claimable.performanceFee)} fee. Aerodrome's gauges stopped paying on 2026-10-22, so nothing new accrues there.`} testId="tile-claim" />
          </BlurFade>

          <div>
            <div className="min-w-0 space-y-4">
              <div className="card p-5">
                <HealthBand hf={view.hf} priceUsd={primary?.priceUsd ?? 0} liquidationPriceUsd={liqPrice} symbol={primary?.symbol ?? "collateral"} ladder={ladder} ladderNote={ladderNote} />
              </div>

              {action && (
                <div className="card border-brass/40 p-5" data-testid="action-panel">
                  <div className="flex items-start justify-between gap-3">
                    <h2 className="text-[17px]">{ACTION_TITLE[action.kind]}</h2>
                    <button className="btn-quiet" onClick={() => setAction(null)} aria-label="Close">
                      ✕
                    </button>
                  </div>
                  {action.kind === "hold-close" && holdError && (
                    <div className="note note-warn" data-testid="hold-close-error">
                      {holdError}{" "}
                      <button className="btn-quiet" onClick={() => setHoldRead((n) => n + 1)}>
                        Read again
                      </button>
                    </div>
                  )}
                  {action.kind === "unwind" && quoteError && (
                    <div className="note note-warn" data-testid="unwind-quote-error">
                      {quoteError.text}{" "}
                      {/* Next up 102: a permanent refusal offers no retry that cannot work. */}
                      {quoteError.retryable && (
                        <button className="btn-quiet" onClick={() => setQuoteAttempt((n) => n + 1)} data-testid="unwind-quote-retry">
                          Quote again
                        </button>
                      )}
                    </div>
                  )}
                  <SignStep
                    key={`${action.kind}-${action.position?.id ?? action.collateral ?? "account"}`}
                    calls={actionPlan}
                    mode={s.mode}
                    flowKind={action.kind}
                    summary={action.position ? `${action.kind} ${action.position.pool ? `${action.position.pool.token0}/${action.position.pool.token1}` : action.position.poolId}` : action.kind === "hold-close" ? `close the ${action.collateral} loan` : `${action.kind} keeper permission`}
                    owner={s.address}
                    demoAccount={DEMO_ACCOUNT}
                    run={runAction}
                    offReason={offReason}
                    doneTitle={ACTION_DONE_TITLE[action.kind]}
                    doneBody={action.kind === "unwind" && withdrawDecision && !withdrawDecision.withdraw ? UNWIND_DONE_KEPT : ACTION_DONE_BODY[action.kind]}
                    onDone={() => action.kind === "unwind" && setUnwindDone(true)}
                  />
                  {/* Door 1 (Next up 20): only once the unwind has FINISHED, a choice about USDC already
                      released — it buys ZEC with that USDC, sent from the wallet after a sweep. It renders
                      NOTHING while NEXT_PUBLIC_ZEC_EXIT_ENABLED is off, which is how it ships today. */}
                  {action.kind === "unwind" && unwindDone && s.mode === "live" && deployment && !deployment.demo && (
                    <div className="mt-4">
                      <ZecExitStep
                        origins={["usdcBase"]}
                        wallet={s.address}
                        forbidden={{ addresses: view.accountAddr ? [view.accountAddr] : [] }}
                        send={async (q, onSubmitted, recheck) => {
                          const c = ctx();
                          if (!c) throw new Error("This page has no connection to Base right now. Nothing has been sent.");
                          return runBaseExit(c, view.accountAddr, deployment.router, q, onSubmitted, recheck);
                        }}
                      />
                    </div>
                  )}
                </div>
              )}

              <KeeperPanel
                grant={grant}
                deployment={deployment}
                collateral={primary?.symbol ?? "your collateral"}
                nowSeconds={nowSeconds}
                onGrant={s.mode === "live" && venueSupported ? () => setAction({ kind: "grant" }) : undefined}
                onRevoke={s.mode === "live" ? () => setAction({ kind: "revoke" }) : undefined}
                busy={!!action}
                venueSupported={venueSupported}
                livePoolTokens={livePoolTokens}
                ladder={ladder}
              />

              {s.mode === "live" && deployment && !deployment.demo && view.holdings.length > 0 && (
                <div className="card p-5 text-[13.5px]" data-testid="keeper-assets">
                  <div className="font-semibold">The keeper on each collateral</div>
                  <p className="mt-1 text-oil-ink3">
                    The keeper acts on a collateral only under the lending contracts you allowed. After the registry changes them, it stops on that
                    collateral until you allow it again — you will see every contract it would run before you sign.
                  </p>
                  <div className="mt-3 flex flex-wrap gap-2">
                    {[...new Set(view.holdings.map((h) => h.symbol))].map((sym) => (
                      <span key={sym} className="inline-flex items-center gap-2">
                      {keeperPaused[sym] === true && <Chip kind="warn">keeper paused on {sym}</Chip>}
                      {keeperPaused[sym] === null && <Chip kind="mute">keeper on {sym}: could not be checked</Chip>}
                      <button
                        className="btn-ghost"
                        disabled={!!action}
                        data-testid={`keeper-asset-${sym}`}
                        onClick={async () => {
                          const c = ctx();
                          if (!c) return;
                          setKeeperAssetError(null);
                          try {
                            const asset = BASE_TOKENS[sym as CollateralSymbol].address as Address;
                            const venues = await readExitVenues(c.read, deployment.registry, asset);
                            // Next up 151: mark what arrived since the last allow; an unreadable record is "unknown", never "none new".
                            const since: KeeperListSince = view.accountAddr
                              ? await readKeeperListSince(c.read, { router: deployment.router, account: view.accountAddr, asset, venues })
                              : { kind: "unknown", reason: "no account address" };
                            setAction({ kind: "keeper-asset", collateral: sym as CollateralSymbol, venues, since });
                          } catch (e) {
                            setKeeperAssetError((e as Error).message);
                          }
                        }}
                      >
                        Keep the keeper on {sym}
                      </button>
                      </span>
                    ))}
                  </div>
                  {Object.values(keeperPaused).some((v) => v === true) && (
                    <p className="mt-2 text-status-warn" data-testid="keeper-paused">
                      The keeper is paused on {Object.entries(keeperPaused).filter(([, v]) => v === true).map(([k]) => k).join(" and ")}: its lending contracts changed, or you have not allowed them yet.
                      {largestCollateral && keeperPaused[largestCollateral] === true ? ` ${largestCollateral} is your largest collateral, so the keeper does not protect this account at all until you allow it again.` : ""}
                    </p>
                  )}
                  {keeperAssetError && <p className="mt-2 text-status-warn">The lending contracts could not be read, so nothing can be signed yet: {keeperAssetError}.</p>}
                </div>
              )}

              {view.lpUnreadable && (
                <div className="card p-5 text-[13.5px]" role="alert">
                  <div className="font-semibold">Positions could not be read.</div>
                  <p className="mt-1 text-oil-ink3">{lpUnreadableNote(view.lpUnreadable, view.lpDetailUnread)}</p>
                </div>
              )}
              {view.lpDirectOverflow && view.lpDirectOverflow.held > view.lpDirectOverflow.scanned && (
                <p className="mt-1 text-[12.5px] text-oil-ink3" data-testid="lp-direct-overflow">
                  Your account holds {view.lpDirectOverflow.held} unstaked Aerodrome Slipstream tokens; only the first {view.lpDirectOverflow.scanned} are listed.
                </p>
              )}
              {view.positions.length === 0 && !view.lpUnreadable && <div className="card p-6 text-center text-[13.5px] text-oil-ink3">No LP positions.</div>}
              {view.positions.map((p) => (
                <PositionCard key={p.id} p={p} advanced={mode === "advanced"} onClaim={(pos) => setAction({ kind: "claim", position: pos })} onUnwind={(pos) => setAction({ kind: "unwind", position: pos })} busy={!!action} />
              ))}

              {/* Next up 1b: a loan with no liquidity position (hold or spot) closes here, one Close per collateral. */}
              {holdClosable.map((sym) => (
                  <div key={`hold-${sym}`} className="card flex flex-wrap items-center justify-between gap-3 p-4" data-testid={`hold-close-card-${sym}`}>
                    <p className="text-[13.5px]">
                      A loan against your {sym}, with no liquidity position. Close it: repay, take the {sym} back, and move it to your wallet.
                    </p>
                    <button className="btn-ghost" disabled={!!action} onClick={() => setAction({ kind: "hold-close", collateral: sym })} data-testid={`hold-close-${sym}`}>
                      Close the loan
                    </button>
                  </div>
                ))}

              <details className="text-[13px] text-oil-ink2">
                <summary className="chev cursor-pointer">Details</summary>
                <div className="mt-2 space-y-3">
                  {view.hasDebt && debtUnproven && <p data-testid="debt-unproven">{debtUnproven}.</p>}
                  {view.hasDebt && !debtUnproven && (
                    <p className="num">
                      Borrowed {fmtUsd(view.debtUsd)} USDC against {view.holdings.map((h) => `${fmtAmount(h.amount, 6)} ${h.symbol}`).join(", ")} ({fmtUsd0(view.collateralUsd)}); loan-to-value (LTV) {fmtPct(ltvBps / 100, 1)}, account liquidation threshold {fmtPct(view.ltBps / 100, 1)}.
                      {primary ? ` Liquidation at ${fmtUsd0(liqPrice)}; ${primary.symbol} now ${fmtUsd0(primary.priceUsd)}.` : ""}
                    </p>
                  )}
                  {view.unpriced.length > 0 && (
                    <p className="note note-brass" data-testid="unpriced-collateral">
                      {view.unpriced.join(", ")} could not be priced right now, so {view.unpriced.length === 1 ? "it is" : "they are"} left out of the collateral, loan-to-value and liquidation figures here. The health factor above is the lender&apos;s own.
                    </p>
                  )}
                  <p>
                    {source === "live"
                      ? view.venues
                        ? `Read from ${view.venues.venues.length} lending venue${view.venues.venues.length === 1 ? "" : "s"} the registry names (${view.venues.venues.map((v) => (v.kind === "aave" ? "Aave v3" : `venue ${shortAddress(v.venue)}`)).join(", ")}).`
                        : "Read from Aave v3 on Base."
                      : `Snapshot ${market.readAt.slice(0, 10)}.`}{" "}
                    Anything you can do from the account, the keeper can only do within your grant.
                  </p>
                  {view.holdings.length > 0 && (
                    <ul className="num space-y-1">
                      {view.holdings.map((h) => (
                        <li key={`${h.symbol}-${h.venue ?? "aave"}`} className="flex justify-between">
                          <span>
                            {fmtAmount(h.amount, 8)} {h.symbol}{" "}
                            <span className="text-oil-ink3">
                              · threshold {fmtPct(h.ltBps / 100, 0)} · {h.venueKind === "aave" ? "Aave v3" : `venue ${h.venue ? shortAddress(h.venue) : "?"}`}
                            </span>
                          </span>
                          <span>{fmtUsd(h.usd)}</span>
                        </li>
                      ))}
                      {view.accountUsdc > 0 && (
                        <li className="flex justify-between">
                          <span>
                            {fmtAmount(view.accountUsdc, 2)} USDC <span className="text-oil-ink3">· held in your account</span>
                          </span>
                          <span>{fmtUsd(view.accountUsdc)}</span>
                        </li>
                      )}
                    </ul>
                  )}
                </div>
              </details>

              {mode === "advanced" && (
                <div className="card p-5" data-testid="raw-account">
                  <h3 className="text-[15px]">Raw account data</h3>
                  <dl className="mono mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-oil-ink2">
                    <dt className="text-oil-ink3">wallet</dt>
                    <dd>{s.address}</dd>
                    <dt className="text-oil-ink3">Oilskin account</dt>
                    <dd>{view.accountAddr ?? "—"}</dd>
                    <dt className="text-oil-ink3">factory / router</dt>
                    <dd>{deployment ? `${deployment.factory} / ${deployment.router}${deployment.demo ? " (demo)" : ""}` : "not configured"}</dd>
                    <dt className="text-oil-ink3">registry / LP venue / Aave venue / engine</dt>
                    <dd>{deployment ? `${deployment.registry} / ${deployment.lpVenue} / ${deployment.aaveVenue} / ${deployment.engine}` : "—"}</dd>
                    <dt className="text-oil-ink3">account data</dt>
                    <dd>
                      collateral {fmtUsd(view.collateralUsd)} · debt {fmtUsd(view.debtUsd)} · blended LT {view.ltBps} bps · HF {fmtHf(view.hf)}
                    </dd>
                    <dt className="text-oil-ink3">venues (ICollateralVenue)</dt>
                    <dd data-testid="raw-venues">
                      {view.venues
                        ? view.venues.venues.length
                          ? view.venues.venues
                              .map((v) => `${shortAddress(v.venue)} ${v.kind}${v.current ? "" : " (previous)"} · HF ${v.readable ? fmtHf(v.healthFactor) : "unreadable"} · debt ${v.debtUsdc === null ? "unreadable" : `${fmtAmount(v.debtUsdc, 2)} USDC`}`)
                              .join(" ; ")
                          : "registry names no venue"
                        : "registry unknown — Aave pool only"}
                      {view.venues?.unreadableReason ? ` — ${view.venues.unreadableReason}` : ""}
                    </dd>
                    <dt className="text-oil-ink3">keeper</dt>
                    <dd>{deployment?.keeper ?? "not configured"} — grants are revocable from your account (revokeAll)</dd>
                  </dl>
                </div>
              )}

              <Disclosures scope="dashboard" title="Risks" />

              <details className="text-[13px] text-oil-ink2">
                <summary className="chev cursor-pointer">Activity</summary>
                <div className="mt-2">
                  <ActivityRail items={view.activity} source={s.mode === "demo" ? "demo" : view.activity.length ? "cache" : "chain"} />
                </div>
              </details>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
