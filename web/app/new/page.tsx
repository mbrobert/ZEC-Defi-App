"use client";

import { Suspense, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import type { Address } from "viem";
import { readExitVenues, readKeeperPaused } from "@/lib/reads";
import { usePublicClient, useSignTypedData, useWriteContract } from "wagmi";
import { COLLATERAL_SYMBOLS, ENTRY_HF_FLOOR, isCollateralSymbol, lpPoolId, type CollateralSymbol } from "@zyo/shared";
import { BASE_TOKENS, CHAIN_ID, COLLATERAL_ASSETS } from "@/lib/chain";
import { useAccountRead, useCbZecLane, useDeployment, useEntryCheck, useForecast, useGate, useKeeperGrant, useMarket, useSession, useSigningOff } from "@/lib/hooks";
import { marketForCollateral } from "@/lib/cbzec";
import { cbzecPins } from "@/lib/env";
import { entryRefusal } from "@/lib/entryGuard";
import { grantCoversOpen, grantDebtUsd, grantSizingComplete, sizingBasisOf } from "@/lib/keeper";
import { gateForDeployment } from "@/lib/gate";
import { useMode } from "@/lib/mode";
import { BASE_STALE_MARKET_WORDS, canSignWithMarketSource } from "@/lib/solana/sign-gate";
import { fromAtomic } from "@/lib/math";
import { buildOpenPlan, deadlineFromNow, lpEntriesClosedLine, UNWIND_SELECTOR, type OpenPlanInput } from "@/lib/plan";
import { cbZecCapNeeded, cbZecGrantPriceUsd, grantCapPrices, GrantTokenUnknown, grantLineCaps, grantPoolTokenPricing, grantTokenLimits, poolImpliedUsdPrices, readPermit2Allowance, runOpen, waitForOwnReceipt, type Emit } from "@/lib/execute";
import { WIZARD_STEPS, clampEntryHf, defaultWizardState, deriveReview, hfBoundsFor, needsHfAcknowledgment, needsLowHfAcknowledgment, otherBooksFor, type WizardState } from "@/lib/wizard";
import { DEMO_ACCOUNT } from "@/lib/demo";
import { cbZecProbeSubjects, probeB20Policy } from "@/lib/b20";
import Chip from "@/components/Chip";
import type { B20ProbeVerdict } from "@zyo/shared";
import { fmtUsd } from "@/lib/format";
import Steps from "@/components/Steps";
import { BlurFade } from "@/components/magicui/BlurFade";
import CollateralStep from "@/components/wizard/CollateralStep";
import SettingStep from "@/components/wizard/SettingStep";
import StrategyStep from "@/components/wizard/StrategyStep";
import ReviewStep from "@/components/wizard/ReviewStep";
import SignStep from "@/components/wizard/SignStep";

export default function NewPositionPage() {
  return (
    <Suspense fallback={null}>
      <Wizard />
    </Suspense>
  );
}

function Wizard() {
  const params = useSearchParams();
  const initial = params.get("collateral");
  const s = useSession();
  // Review of Next up 152 (round three): SignStep is keyed by the last CONNECTED wallet, not by s.address — a lock or a
  // dropped session maps s.address to the demo owner and back, and a remount then would forget a running flow, its
  // in-session panel or its done card and offer Start again. Only a real switch to another wallet remounts it.
  const [signWallet, setSignWallet] = useState("");
  useEffect(() => {
    if (s.connected) setSignWallet(s.address.toLowerCase());
  }, [s.connected, s.address]);
  // Round four: while that wallet is locked the kept mount stays LIVE under it and paused — nothing simulates, prompts
  // or releases under the demo owner.
  const { mode } = useMode();
  const { market, source } = useMarket();
  const { gate: servedGate } = useGate();
  const { deployment } = useDeployment();
  const offReason = useSigningOff();
  // W3-LOW-3: a direct-venue pool is only offered where the deployment has the direct venue.
  const gate = useMemo(() => gateForDeployment(servedGate, deployment), [servedGate, deployment]);
  const { account, refetch: refetchAccount, error: accountUnread } = useAccountRead(market);
  const publicClient = usePublicClient({ chainId: CHAIN_ID });
  const { writeContractAsync } = useWriteContract();
  const { signTypedDataAsync } = useSignTypedData();

  const [step, setStep] = useState(0);
  const [state, setState] = useState<WizardState>(() =>
    defaultWizardState(isCollateralSymbol(initial) && (COLLATERAL_ASSETS[initial].enabled || COLLATERAL_ASSETS[initial].switch === "registry") ? initial : "cbBTC"),
  );
  const [deadline, setDeadline] = useState(() => deadlineFromNow());
  const patch = (p: Partial<WizardState>) => setState((st) => ({ ...st, ...p }));

  // The registry's entry floor, read from the deployment (the shared constant in demo mode): the slider's minimum.
  const floor = deployment?.entryHfFloor ?? ENTRY_HF_FLOOR;
  const predictedAccount: Address | null = s.mode === "demo" ? DEMO_ACCOUNT : (account?.account ?? null);

  // The cbZEC lane (MASTER-PLAN Next up 1): read in every live session — its pins also guard the other collaterals
  // (a venue answering with another Morpho, registry or loan token refuses every open: `suspect`).
  const lane = useCbZecLane(deployment, s.mode === "demo" ? null : predictedAccount, s.mode === "live");
  const laneSuspect = lane?.status === "shut" && lane.suspect;
  // A `switch: "registry"` row (cbZEC) is offered only live, with the registry's isEnabled read true and the lane open.
  const registryOpen = useMemo<Partial<Record<CollateralSymbol, boolean>>>(
    () => ({ cbZEC: s.mode === "live" && deployment?.registryEnabled?.cbZEC === true && lane?.status === "open" }),
    [s.mode, deployment, lane],
  );
  const offered = (c: CollateralSymbol) => COLLATERAL_ASSETS[c].enabled || (COLLATERAL_ASSETS[c].switch === "registry" && registryOpen[c] === true);
  // cbZEC is priced on Morpho's cbZEC/USDC market, never on Aave's (no cbZEC reserve there).
  const pricedMarket = useMemo(() => marketForCollateral(market, state.collateral, lane), [market, state.collateral, lane]);
  const rowsMarket = useMemo(() => marketForCollateral(market, "cbZEC", lane), [market, lane]);
  const bounds = useMemo(() => (offered(state.collateral) ? hfBoundsFor(pricedMarket, state.collateral, floor) : null), [pricedMarket, state.collateral, floor, registryOpen]);

  // If the chosen asset is not offered (or its live read says unusable), fall back to the first one that is — but
  // not while the cbZEC lane is still being read, or a link to cbZEC would always land on cbBTC.
  const laneLoading = s.mode === "live" && state.collateral === "cbZEC" && (lane === null || !deployment);
  useEffect(() => {
    if (!bounds && !laneLoading) {
      const usable = COLLATERAL_SYMBOLS.find((c) => offered(c) && hfBoundsFor(marketForCollateral(market, c, lane), c, floor));
      if (usable && usable !== state.collateral) setState((st) => ({ ...st, collateral: usable }));
    }
    // offered reads registryOpen, listed.
  }, [market, lane, state.collateral, bounds, floor, laneLoading, registryOpen]);

  // The HF the position is priced at: the chosen one, pulled up to the asset's offered minimum when it
  // sits under it (the Sheltered mark on an asset whose cap binds above it). Applied at read time, not
  // written into state, so a switch of collateral re-derives it and a chosen 1.95 survives the switch.
  const effective = useMemo<WizardState>(() => (bounds ? { ...state, entryHf: clampEntryHf(state.entryHf, bounds) } : state), [state, bounds]);
  // The sub-mark acknowledgment names the collateral and its drawdown: a change of either voids it.
  useEffect(() => {
    setState((st) => (st.hfAcknowledged || st.lowHfAcknowledged ? { ...st, hfAcknowledged: false, lowHfAcknowledged: false } : st));
  }, [state.collateral, state.amount]);

  // Simple mode never carries Advanced overrides.
  useEffect(() => {
    if (mode === "simple" && (state.customWidthBps !== null || state.customDelayHours !== null || !state.keeperProtection)) {
      setState((st) => ({ ...st, customWidthBps: null, customDelayHours: null, keeperProtection: true, bandToleranceBps: defaultWizardState().bandToleranceBps }));
    }
  }, [mode, state.customWidthBps, state.customDelayHours, state.keeperProtection]);

  // The forecast at THIS position: the chosen entry HF and the deposit's USD value (live mode asks
  // the service for the rate after this borrow; demo mode serves the snapshot at the floor).
  const depositUsdForQuery = (Number(state.amount) || 0) * (pricedMarket.reserves[state.collateral]?.priceUsd ?? 0);
  const { forecast: servedForecast } = useForecast({
    collateral: state.collateral,
    entryHf: Number.isFinite(effective.entryHf) ? Math.round(effective.entryHf * 1e4) / 1e4 : undefined,
    depositUsd: depositUsdForQuery > 0 ? depositUsdForQuery : undefined,
  });
  // W3-LOW-3 again: a direct-venue pool is only openable where the deployment has the direct venue. cbZEC opens hold
  // or spot only in stage 1 (MASTER-PLAN Next up 1): no pool cards for it.
  const forecast = useMemo(
    () =>
      // D26: while the registry owner has closed new liquidity positions, no pool card is offered at all.
      state.collateral === "cbZEC" || deployment?.lpEntriesClosed
        ? { ...servedForecast, cells: [] }
        : deployment?.lpVenueDirect
          ? servedForecast
          : { ...servedForecast, cells: servedForecast.cells.filter((c) => c.pool.protocol !== "DIRECT") },
    [servedForecast, deployment, state.collateral]
  );
  // The cbZEC entry guard's refusal (D18) lands first in review.problems, so the review alert shows it and Next stays
  // shut. Null in demo mode and for an unguarded venue: cbBTC / WETH are unchanged.
  // cbZEC's entry check is asked of the PINNED venue inside the lane read; this one goes through the registry.
  const entryCheck = useEntryCheck(deployment, effective.collateral === "cbZEC" ? null : effective.collateral);


  const balance = useMemo(() => {
    const raw = account?.walletBalances[state.collateral];
    return raw === undefined ? undefined : fromAtomic(raw, COLLATERAL_ASSETS[state.collateral].decimals);
  }, [account, state.collateral]);

  // AUDIT-2026-09-06 §4 item 9: the B20 probe runs before an open that moves cbZEC (the USDC/cbZEC
  // pool, or cbZEC as collateral once enabled), not only on the spot page — the copy says it does.
  const b20Subjects = useMemo(
    () => cbZecProbeSubjects({ collateral: state.collateral, strategy: state.strategy, wallet: s.connected ? s.address : null, account: s.mode === "demo" ? null : predictedAccount }),
    [state.collateral, state.strategy, s.connected, s.address, s.mode, predictedAccount],
  );
  const b20Key = b20Subjects.map((x) => `${x.who}:${x.address ?? "-"}`).join(",");
  const [b20Probes, setB20Probes] = useState<{ key: string; verdicts: B20ProbeVerdict[] } | null>(null);
  useEffect(() => {
    if (b20Subjects.length === 0 || !publicClient || s.mode === "demo") {
      setB20Probes(null);
      return;
    }
    let cancelled = false;
    setB20Probes(null);
    Promise.all(b20Subjects.map((x) => probeB20Policy(publicClient as never, BASE_TOKENS.cbZEC.address, x.address, x.label)))
      .then((verdicts) => {
        if (!cancelled) setB20Probes({ key: b20Key, verdicts });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
    // b20Key carries every input b20Subjects is built from.
  }, [b20Key, publicClient, s.mode]);
  const b20ForReview = b20Probes && b20Probes.key === b20Key ? b20Probes.verdicts : null;

  const review = useMemo(
    () =>
      deriveReview(
        effective,
        pricedMarket,
        gate,
        forecast,
        floor,
        entryRefusal(entryCheck),
        effective.collateral === "cbZEC" ? { lane, registryEnabled: deployment?.registryEnabled?.cbZEC, b20: b20ForReview, floorWad: deployment?.entryHfFloorWad } : null,
        deployment ? { closed: deployment.lpEntriesClosed, reason: deployment.lpEntriesReason } : null,
        // Next up 132: the account's lowest book elsewhere — the chain records the worst book, and that sets the ladder.
        s.mode === "live" && account?.deployed ? otherBooksFor(account.venues, effective.collateral) : null,
      ),
    [effective, pricedMarket, gate, forecast, floor, entryCheck, lane, deployment, b20ForReview, s.mode, account],
  );

  // The acknowledgment names THIS position's numbers; any change to them un-ticks it.
  const ackKey = `${state.collateral}|${state.amount}|${effective.entryHf}|${state.strategy?.kind ?? ""}|${state.strategy?.kind === "lp" ? `${state.strategy.entry.poolId}/${state.strategy.entry.setting}` : ""}|${state.customWidthBps ?? ""}|${state.customDelayHours ?? ""}|${review?.borrowAtomic ?? ""}`;
  const [ackFor, setAckFor] = useState<string | null>(null);
  useEffect(() => {
    if (state.acknowledged && ackFor !== ackKey) setState((st) => ({ ...st, acknowledged: false }));
  }, [ackKey, ackFor, state.acknowledged]);
  const acknowledge = (v: boolean) => {
    setAckFor(v ? ackKey : null);
    setState((st) => ({ ...st, acknowledged: v }));
  };


  // Reduction 1 (FLOWS.md §9, 2026-11-23): the wallet's allowance to Permit2 for the chosen collateral, so the
  // approve is planned only when it is short. Unknown (demo, no wallet, a failed read) leaves it undefined, and
  // the plan then asks — the safe direction. runOpen reads it again at sign time and decides from that.
  const [permit2Allowance, setPermit2Allowance] = useState<bigint | undefined>(undefined);
  useEffect(() => {
    setPermit2Allowance(undefined);
    if (s.mode !== "live" || !s.connected || !publicClient) return;
    let current = true;
    readPermit2Allowance(publicClient as never, BASE_TOKENS[state.collateral].address, s.address).then((v) => {
      if (current) setPermit2Allowance(v);
    });
    return () => {
      current = false;
    };
  }, [state.collateral, s.address, s.connected, s.mode, publicClient, step]);

  // The keeper grant asked for at open is sized from the debt the account will carry AFTER the open, and covers
  // every pool the account already holds, not only this open's (a held collateral is only withdrawn, which the
  // account never charges to a budget; any line the live grant holds is carried forward by runOpen, at most at what this app would set for it): account.grant REPLACES the lines,
  // so a grant sized for this position alone shrank the keeper's budget under the rest (AUDIT-2026-11-22 FS-4).
  // The debt comes from the one nullable read the dashboard's grant uses too (grantDebtUsd): a debt that cannot
  // be read refuses to size, by name, before anything is signed.
  const sizeOpenGrant = async (borrowUsdc: number): Promise<{ limits: ReturnType<typeof grantTokenLimits>; caps: ReturnType<typeof grantLineCaps> } | Error> => {
    const debt = s.mode === "demo" ? { usd: 0 } : grantDebtUsd(account ?? null, market.reserves.USDC?.priceUsd ?? 1);
    if ("refused" in debt) return new Error(`${debt.refused}, so the keeper's daily budgets cannot be sized for the debt this account will carry`);
    if (s.mode === "live" && account?.deployed && account.lpUnreadable) return new Error("your existing positions could not be read, so the keeper's budgets cannot be sized to cover them");
    try {
      const r = market.reserves[state.collateral];
      const lpPool = state.strategy?.kind === "lp" ? state.strategy.entry.pool : null;
      const heldPools = s.mode === "live" && account?.deployed ? account.lpPositions.flatMap((p) => (p.pool ? [p.pool] : [])) : [];
      const pools = [...heldPools, ...(lpPool ? [lpPool] : [])];
      // A HELD pool's token this app cannot know is skipped (a live line for it is not carried: Next up 13); the NEW
      // pool's tokens are all priced, so an unknown one there refuses by name (GrantTokenUnknown).
      const heldSymbols = heldPools.flatMap((p) => [p.token0, p.token1]).filter((sym) => sym in BASE_TOKENS);
      const symbols = [...new Set([...heldSymbols, ...(lpPool ? [lpPool.token0, lpPool.token1] : [])])];
      // A pool token Aave does not list (cbZEC) is sized at the pool's own USDC price (W3-MED-1).
      const withAddress = pools.filter((p) => p.poolAddress);
      const implied = withAddress.length && publicClient ? await poolImpliedUsdPrices(publicClient as never, withAddress.map((p) => ({ poolAddress: p.poolAddress as Address, token0: p.token0, token1: p.token1 }))) : {};
      // cbZEC's line is priced at the LOWER of Morpho's oracle and the Aero pool's live spot (founder answer e).
      let collateralPriceUsd = r?.priceUsd ?? NaN;
      let cbZecPrice: number | undefined;
      // Also for the caps whenever cbZEC is held or carried in the live grant (review of b9c207c, G2): a carried line
      // with no cap is refused. Required only when cbZEC is the collateral being sized.
      const held = s.mode === "live" ? (account?.collateral ?? []).map((h) => h.symbol as string) : [];
      if (cbZecCapNeeded({ collateral: state.collateral, held, liveTokens: (liveGrant?.tokens ?? []).map((t) => t.token) })) {
        const p = publicClient && deployment && !deployment.demo ? await cbZecGrantPriceUsd(publicClient as never, { registry: deployment.registry, pins: cbzecPins(), zecUsd: market.zecUsdAgreed ?? null }) : new Error("cbZEC's price could not be read");
        if (p instanceof Error) {
          if (state.collateral === "cbZEC") return p;
        } else {
          cbZecPrice = p;
          if (state.collateral === "cbZEC") collateralPriceUsd = p;
        }
      }
      const limits = grantTokenLimits(
        debt.usd + borrowUsdc,
        { address: BASE_TOKENS[state.collateral].address, symbol: state.collateral, decimals: BASE_TOKENS[state.collateral].decimals, priceUsd: collateralPriceUsd },
        grantPoolTokenPricing(symbols, market, implied),
      );
      // Next up 13: the most this app would set per token, from the same debt and prices — a live line the open's
      // grant carries forward (another position's leg) is checked against it before the owner re-signs it.
      const caps = grantLineCaps(debt.usd + borrowUsdc, grantCapPrices({ implied, market, cbZecPrice }));
      return { limits, caps };
    } catch (e) {
      return e as Error;
    }
  };

  // Reduction 2 (FLOWS.md §9): does the account's live keeper grant already cover this open? Only then is the
  // grant planned as not needed. runOpen reads the grant again at sign time and decides from that read.
  const { grant: liveGrant } = useKeeperGrant(s.mode === "live" && account?.deployed ? account.account : null, deployment);
  const [grantCovered, setGrantCovered] = useState<boolean | undefined>(undefined);
  // Review of Next up 44: the collateral's lending contracts, read before Review. When the list holds a previous one,
  // the open adds the owner's explicit allow for the keeper, showing every contract (the router will not let an open
  // consent to that list).
  const [keeperAssetVenues, setKeeperAssetVenues] = useState<Address[] | undefined>(undefined);
  /** Review of 443edd8: the list could not be read — Start stays off (the allow step cannot be decided). */
  const [keeperAssetUnread, setKeeperAssetUnread] = useState(false);
  /**
   * Review of 443edd8: a returning account whose recorded list is out of date (a previous contract removed since) is
   * paused even on a one-contract list, and an open does not re-consent — so the allow step is added whenever the chain
   * says the keeper would be refused on this collateral, or cannot say.
   */
  const [keeperAssetNeedsAllow, setKeeperAssetNeedsAllow] = useState(false);
  useEffect(() => {
    setKeeperAssetVenues(undefined); // a collateral switch never carries the old list
    setKeeperAssetUnread(false);
    setKeeperAssetNeedsAllow(false);
    if (s.mode !== "live" || !publicClient || !deployment || deployment.demo) return;
    let current = true;
    const asset = BASE_TOKENS[state.collateral].address as Address;
    (async () => {
      const v = await readExitVenues(publicClient as never, deployment.registry, asset);
      let needs = v.length > 1;
      if (!needs && account?.deployed && account.account && deployment.keeper) {
        needs = (await readKeeperPaused(publicClient as never, { account: account.account, keeper: deployment.keeper, router: deployment.router, asset, nowS: 0 })) !== false;
      }
      if (current) {
        setKeeperAssetVenues(v);
        setKeeperAssetNeedsAllow(needs);
      }
    })().catch(() => current && setKeeperAssetUnread(true));
    return () => {
      current = false;
    };
  }, [s.mode, publicClient, deployment, state.collateral, account?.deployed, account?.account]);
  // Why the grant cannot be sized, shown on the review step before Start (runOpen refuses the same case, before any prompt).
  const [grantSizingError, setGrantSizingError] = useState<string | null>(null);
  // A permanent reason (a pool token this app cannot know): the open goes ahead without keeper protection, said first.
  const [grantWontProtect, setGrantWontProtect] = useState<string | null>(null);
  const borrowForGrant = review?.loan.borrowUsdc ?? 0;
  // The grant is asked for only when protection is on AND the keeper can watch this collateral (M-HIGH-2).
  const keeperWanted = state.keeperProtection && !(deployment?.unsupportedVenues ?? []).includes(state.collateral);
  // Every held position's pool is known (its known tokens are then sized; an unknown token can never have had a
  // line): only then may a re-grant drop an unlisted live line instead of carrying it forward.
  // Next up 35: one chain-only answer (`grantSizingComplete` in lib/keeper) — a detail row that did not come back, or a
  // direct list cut off at its window, keeps every live line carried forward.
  const sizingComplete = s.mode !== "live" || !account?.deployed || grantSizingComplete(account);
  useEffect(() => {
    if (s.mode !== "live" || !keeperWanted || !deployment?.keeper) {
      setGrantCovered(undefined);
      setGrantSizingError(null);
      setGrantWontProtect(null);
      return;
    }
    // The account read reloads every minute; while it does, the previous answers stay (no flicker).
    if (!account) return;
    const keeper = deployment.keeper;
    let current = true;
    sizeOpenGrant(borrowForGrant).then((sized) => {
      if (!current) return;
      const limits = sized instanceof Error ? sized : sized.limits;
      if (limits instanceof GrantTokenUnknown) {
        setGrantWontProtect(limits.message);
        setGrantSizingError(null);
        setGrantCovered(undefined);
        return;
      }
      if (limits instanceof Error) {
        setGrantSizingError(limits.message);
        setGrantWontProtect(null);
        setGrantCovered(undefined);
        return;
      }
      setGrantSizingError(null);
      setGrantWontProtect(null);
      setGrantCovered(liveGrant ? grantCoversOpen(liveGrant, { router: deployment.router, selector: UNWIND_SELECTOR, keeper }, limits, Math.floor(Date.now() / 1000)) : false);
    });
    return () => {
      current = false;
    };
    // sizeOpenGrant reads account, market, state.collateral, state.strategy, deployment, liveGrant and publicClient: all listed.
  }, [liveGrant, s.mode, deployment, keeperWanted, state.collateral, state.strategy, borrowForGrant, account, market, publicClient]);

  const planInput = useMemo<OpenPlanInput | null>(() => {
    if (!review) return null;
    const lp = state.strategy?.kind === "lp" ? state.strategy.entry : null;
    return {
      owner: s.address,
      strategy: lp ? "lp" : "hold",
      accountDeployed: s.mode === "demo" ? false : !!account?.deployed,
      predictedAccount,
      collateral: state.collateral,
      collateralAmount: state.amount || "0",
      borrowUsdc: review.loan.borrowUsdc,
      // cbZEC: the borrow sized in base units with the venue's arithmetic (answer b); absent for cbBTC / WETH.
      ...(review.borrowAtomic !== undefined ? { borrowAtomic: review.borrowAtomic } : {}),
      // The engine's bytes32, or the pool address padded for a pool held on the direct venue.
      enginePoolId: lp ? lpPoolId(lp.pool) : undefined,
      poolVenue: lp ? (lp.pool.protocol === "DIRECT" ? "direct" : "engine") : undefined,
      poolLabel: lp ? `${lp.pool.token0}/${lp.pool.token1}` : undefined,
      lpParams: review.lpParams ?? { rangeWidthBps: 1500, rebalanceDelayHours: 12, autoCompoundEnabled: true },
      deployment,
      deadline,
      bandToleranceBps: state.bandToleranceBps,
      // Audit wave 2, M-HIGH-2: never ask for a keeper permission the keeper cannot honour.
      keeperProtection: state.keeperProtection && !(deployment?.unsupportedVenues ?? []).includes(state.collateral),
      entryHf: review.loan.entryHf,
      // RT-20261126-23: the open carries this as its signed minimum (less the cushion). The lower of the HF shown and the
      // slider's: for a cbZEC loan the shown HF is priced in USD, the venue counts its own oracle, and the borrow is
      // sized so the venue lands at or above the slider.
      minEntryHf: Math.min(review.loan.entryHf, effective.entryHf),
      permit2Allowance: permit2Allowance,
      existingGrantCovers: grantCovered,
      keeperAssetVenues: keeperAssetVenues && keeperAssetNeedsAllow ? keeperAssetVenues : undefined,
      grantSizingComplete: sizingComplete,
      // Next up 130: the read this grant is sized from; runOpen re-reads the account at sign time and compares.
      grantSizedFrom: s.mode === "live" ? sizingBasisOf(account) : null,
    };
  }, [review, s.address, s.mode, account, predictedAccount, state, deployment, deadline, permit2Allowance, grantCovered, sizingComplete, keeperAssetVenues, keeperAssetNeedsAllow]);

  const calls = useMemo(() => {
    if (!planInput) return [];
    try {
      return buildOpenPlan(planInput);
    } catch {
      return [];
    }
  }, [planInput]);

  // A live session never signs a loan sized from the bundled market snapshot (the hook falls back to it when the read fails).
  const marketOk = canSignWithMarketSource(source, s.mode);
  const canNext = (): boolean => {
    switch (step) {
      case 0:
        return !!bounds && Number(state.amount) > 0 && !s.wrongNetwork;
      case 1:
        // A finite HF at or above the offered minimum, acknowledged when it is under the Sheltered mark.
        // A cbZEC top-up asks the tick for the whole position's HF when that is the lower one (review of b9c207c, S1).
        return !!bounds && Number.isFinite(effective.entryHf) && effective.entryHf >= bounds.minHf - 1e-9 && (!needsHfAcknowledgment(Math.min(effective.entryHf, review?.positionHf ?? Infinity)) || state.hfAcknowledged) && (!needsLowHfAcknowledgment(Math.min(effective.entryHf, review?.positionHf ?? Infinity)) || state.lowHfAcknowledged);
      case 2:
        return !!state.strategy;
      case 3:
        return !!review && review.problems.length === 0 && calls.length > 0 && state.acknowledged && marketOk && !grantSizingError && !laneSuspect && !(s.mode === "live" && accountUnread) && !(s.mode === "live" && state.keeperProtection && keeperAssetVenues === undefined);
      default:
        return false;
    }
  };

  // What was reviewed when Continue was pressed (review of b9c207c, G3): the Sign step signs only that. A lane refresh
  // that re-sizes the cbZEC borrow changes the ack key and un-ticks the acknowledgment; run() then refuses.
  const [signedFor, setSignedFor] = useState<string | null>(null);
  const [staleSign, setStaleSign] = useState(false);
  /**
   * Final review of Next up 152: once an open of the reviewed plan has been broadcast from this page, that review is
   * used up — held here, in the page, which outlives every Sign step mount (a wallet switch remounts it fresh). A second
   * Start for the same plan, after a switch back or while the first lands in the background, goes back to Review.
   */
  const [openedFromHere, setOpenedFromHere] = useState(false);
  useEffect(() => {
    if (state.acknowledged) setStaleSign(false);
  }, [state.acknowledged]);
  const next = () => {
    if (step === 3) {
      setDeadline(deadlineFromNow());
      setSignedFor(ackKey);
    }
    setStep((x) => Math.min(x + 1, WIZARD_STEPS.length - 1));
  };
  const back = () => setStep((x) => Math.max(x - 1, 0));

  // Live executor: wagmi wallet + viem reads/gas behind the small interfaces lib/execute expects.
  const run = async (emit: Emit) => {
    if (!planInput || !publicClient) return null;
    if (!marketOk) throw new Error(BASE_STALE_MARKET_WORDS);
    if (!state.acknowledged || signedFor !== ackKey || !review || review.problems.length > 0) {
      // Back to Review with the reason, never a Sign step with no way back (second review of the P4 fixes, B).
      setStaleSign(true);
      setStep(3);
      return null;
    }
    // Final review of Next up 152: the review is used up the moment this plan's open is broadcast — whatever the Sign
    // step's mount does afterwards (and in whichever mount the run's events land).
    const openStep = calls.find((c) => c.kind === "open")?.step;
    const tap: Emit = (e) => {
      if (e.type === "submitted" && e.step === openStep) {
        setSignedFor(null);
        setOpenedFromHere(true);
        setState((st) => ({ ...st, acknowledged: false })); // a second open of it is a fresh, deliberate review
      }
      emit(e);
    };
    const sized = await sizeOpenGrant(planInput.borrowUsdc);
    return runOpen(
      {
        wallet: {
          chainId: s.chainId,
          writeContract: (spec) => writeContractAsync({ address: spec.address, abi: spec.abi as never, functionName: spec.functionName, args: spec.args as never, chainId: CHAIN_ID }),
          signTypedData: (td) => signTypedDataAsync(td as never),
          waitForReceipt: (hash) => waitForOwnReceipt(publicClient, hash),
        },
        read: publicClient as never,
        gas: publicClient as never,
        owner: s.address,
        ethPriceUsd: market.reserves.WETH?.priceUsd ?? null,
        nowSeconds: () => Math.floor(Date.now() / 1000),
        // The cbZEC lane, the registry switch and the B20 probes, read again before any prompt (Next up 1).
        cbZec: {
          pins: cbzecPins(),
          probeB20: () => Promise.all(b20Subjects.map((x) => probeB20Policy(publicClient as never, BASE_TOKENS.cbZEC.address, x.address, x.label))),
        },
      },
      planInput,
      calls,
      tap,
      sized instanceof Error ? sized : sized.limits,
      sized instanceof Error ? undefined : sized.caps,
      // Next up 130: the page's own account query, refetched — a refusal leaves the page showing the fresh read.
      async () => (await refetchAccount()).data ?? null,
    );
  };

  // Round five of the review of Next up 152: while the last connected wallet is locked the session reads as demo and the
  // plan is rebuilt for the demo owner — the paused Sign step keeps showing the last LIVE plan. And after a (re)connect,
  // Start waits for the live reads the plan depends on (the account, the keeper's allow on this collateral), the same
  // ones Review's Next waits for: an open must never go out without an allow step the chain needs.
  const signLocked = !!signWallet && !s.connected;
  const liveReadsPending =
    s.mode === "live" && (!!accountUnread || (state.keeperProtection && keeperAssetVenues === undefined))
      ? "Reading your account and this collateral's lending contracts again before anything is signed."
      : null;
  const summary = review ? `${state.amount} ${state.collateral} → borrow ${fmtUsd(review.loan.borrowUsdc)} USDC → ${state.strategy?.kind === "lp" ? `${state.strategy.entry.pool.token0}/${state.strategy.entry.pool.token1}` : "hold"}` : "";
  const lastLivePlan = useRef<{ calls: typeof calls; summary: string } | null>(null);
  if (s.connected) lastLivePlan.current = { calls, summary };

  const advanced = mode === "advanced";
  return (
    <div className={`mx-auto ${advanced ? "max-w-4xl" : "max-w-2xl"}`}>
      <BlurFade>
      <h1 className="text-[22px]">New position</h1>
      <p className="mt-1 text-[13px] text-oil-ink3" data-testid="new-zec-pointer">
        Holding ZEC? <Link href="/onboard" className="text-brass">Start from your ZEC</Link>.
      </p>
      </BlurFade>
      <Steps steps={[...WIZARD_STEPS]} current={step} />

      <div className={advanced ? "grid gap-4 lg:grid-cols-[minmax(0,1fr)_300px]" : ""}>
        <div className="card min-w-0 p-5 sm:p-6">
          {/* Keyed by step: each step's panel arrives with a short Blur Fade, so Continue reads as
              moving forward rather than a cut. The steps were already mounted one at a time. */}
          <BlurFade key={step} duration={0.35} offset={6}>
          {step === 0 && (
            <CollateralStep
              market={rowsMarket}
              registryOpen={registryOpen}
              collateral={state.collateral}
              amount={state.amount}
              balance={balance}
              wrongNetwork={s.wrongNetwork}
              onCollateral={(c) => setState((st) => ({ ...st, collateral: c, amount: defaultWizardState(c).amount, strategy: null }))}
              onAmount={(a) => setState((st) => ({ ...st, amount: a }))}
            />
          )}
          {step === 1 && bounds && (
            <SettingStep
              market={pricedMarket}
              collateral={state.collateral}
              amount={Number(state.amount) || 0}
              bounds={bounds}
              entryHf={effective.entryHf}
              onChange={(hf) => setState((st) => ({ ...st, entryHf: hf, hfAcknowledged: false, lowHfAcknowledged: false }))}
              acknowledged={state.hfAcknowledged}
              onAcknowledge={(v) => setState((st) => ({ ...st, hfAcknowledged: v }))}
              lowAcknowledged={state.lowHfAcknowledged}
              onLowAcknowledge={(v) => setState((st) => ({ ...st, lowHfAcknowledged: v }))}
              keeperProtection={state.keeperProtection}
              positionHf={review?.positionHf}
            />
          )}
          {step === 2 && deployment?.lpEntriesClosed && (
            <div className="note note-brass mb-4 text-[12.5px] text-oil-ink2" data-testid="lp-entries-closed">
              {lpEntriesClosedLine(deployment.lpEntriesReason)}
            </div>
          )}
          {step === 2 && (
            <StrategyStep forecast={forecast} state={state} ltvBps={review?.loan.ltvBps ?? 0} borrowAprPct={pricedMarket.usdcBorrowAprPct} onChange={patch} unsupportedVenues={deployment?.unsupportedVenues ?? []} />
          )}
          {step === 3 && review && <ReviewStep state={state} d={review} calls={calls} marketSource={source} onAcknowledge={acknowledge} grantWontProtect={grantWontProtect} />}
          {step === 3 && b20Subjects.length > 0 && (
            <div className="note note-brass mt-4 text-[12.5px] text-oil-ink2" data-testid="b20-probe">
              {s.mode === "demo" ? (
                <>
                  <Chip kind="mute">Demo</Chip> This moves cbZEC. The B20 transfer check runs only with a wallet connected.
                </>
              ) : b20Probes === null || b20Probes.key !== b20Key ? (
                "This moves cbZEC. Checking whether the B20 token would block the transfer…"
              ) : (
                b20Probes.verdicts.map((v, i) => (
                  <p key={i} className={i > 0 ? "mt-2" : undefined}>
                    <Chip kind={v.status === "clear" ? "good" : v.status === "blocked" ? "crit" : "warn"}>
                      {v.status === "clear" ? "Not blocked now" : v.status === "blocked" ? "Transfer refused" : "Not checked"}
                    </Chip>{" "}
                    {v.sentence}
                  </p>
                ))
              )}
            </div>
          )}
          {step === 4 && review && planInput && (
            <SignStep key={signWallet} calls={signLocked && lastLivePlan.current ? lastLivePlan.current.calls : calls} mode={signLocked ? "live" : s.mode} paused={signLocked} waiting={liveReadsPending} flowKind="open" summary={signLocked && lastLivePlan.current ? lastLivePlan.current.summary : summary} owner={signLocked ? (signWallet as Address) : s.address} demoAccount={DEMO_ACCOUNT} run={run} offReason={offReason} checkReceipt={publicClient ? async (hash) => ({ status: (await publicClient.getTransactionReceipt({ hash })).status }) : undefined} />
          )}
          </BlurFade>

          {grantWontProtect && step === 3 && (
            <div className="note note-warn" data-testid="grant-wont-protect">
              This position will open WITHOUT keeper protection: {grantWontProtect}. Nobody will reduce or close it if its health factor falls.
            </div>
          )}
          {s.mode === "live" && state.keeperProtection && keeperAssetUnread && step === 3 && (
            <div className="note note-warn" data-testid="keeper-asset-unread">
              This collateral&apos;s lending contracts could not be read just now, so the keeper&apos;s permission on it cannot be set up. Nothing can be signed until they are. Try again in a minute.
            </div>
          )}
          {s.mode === "live" && accountUnread && step === 3 && (
            <div className="note note-warn" data-testid="account-unread">
              Your Oilskin account could not be read just now, so nothing can be signed until it is. Try again in a minute.
            </div>
          )}
          {grantSizingError && step === 3 && (
            <div className="note note-warn" data-testid="grant-sizing-refused">
              The keeper permission cannot be sized yet, so this cannot open with protection: {grantSizingError}. A failed read usually clears within a minute.
              {mode === "advanced" ? " Or untick keeper protection." : ""}
            </div>
          )}
          {staleSign && step === 3 && (
            <div className="note note-warn mt-4" role="alert" data-testid="sign-stale">
              {openedFromHere
                ? "An open of this plan was already sent from this page, so nothing was signed again. Check Positions first; to open another, read the numbers above and tick the acknowledgment again."
                : "The loan's numbers changed after you reviewed them, so nothing was signed. Read the new numbers above and tick the acknowledgment again."}
            </div>
          )}
          {laneSuspect && step === 3 && lane?.status === "shut" && (
            <p className="mt-4 text-[13px] text-oil-crit" data-testid="cbzec-suspect">{lane.reason}</p>
          )}
          {!marketOk && step === 3 && (
            <p className="mt-4 text-[13px] text-oil-crit" data-testid="market-stale">{BASE_STALE_MARKET_WORDS}</p>
          )}
          {step < 4 && (
            <div className="mt-7 flex justify-between">
              <button className="btn-ghost" onClick={back} disabled={step === 0} data-testid="wizard-back">
                Back
              </button>
              <button className="btn-brass" onClick={next} disabled={!canNext()} data-testid="wizard-next">
                {step === 3 ? "Continue to sign" : "Continue"}
              </button>
            </div>
          )}
        </div>

        {/* Live projection rail: Advanced only; in Simple each step carries its own numbers. */}
        {advanced && (
          <aside className="card h-max min-w-0 p-5 lg:sticky lg:top-[82px]" data-testid="projection">
            <h2 className="text-[15px]">Projection</h2>
            {review ? (
              <dl className="num mt-2 divide-y divide-white/10 text-[13.5px]">
                <P k="Collateral" v={`${state.amount || 0} ${state.collateral}`} />
                <P k="Value" v={fmtUsd(review.loan.collateralUsd)} />
                <P k="Entry HF" v={Number.isFinite(review.loan.entryHf) ? review.loan.entryHf.toFixed(2) : "∞ (no loan)"} />
                <P k="Setting" v={`${(review.loan.ltvBps / 100).toFixed(2)}% LTV`} />
                <P k="Borrow" v={`${fmtUsd(review.loan.borrowUsdc)} USDC`} />
                <P k="Liquidation" v={`−${review.loan.liquidationDropPct.toFixed(1)}%`} />
                <P k="Borrow rate" v={`${review.borrowAprPct.toFixed(2)}%`} />
                {review.yieldPlan && <P k="Net / yr (model)" v={fmtUsd(review.yieldPlan.totalUsd)} tone={review.yieldPlan.totalUsd >= 0 ? "good" : "crit"} />}
                {(state.strategy?.kind === "hold" || state.strategy?.kind === "spot") && <P k="Strategy" v={state.strategy.kind === "hold" ? "hold USDC" : "spot via CoW"} />}
                {(state.strategy?.kind === "hold" || state.strategy?.kind === "spot") && <P k="Carry / yr" v={`−${fmtUsd(review.holdCostUsdPerYear)}`} tone={review.holdCostUsdPerYear > 0 ? "crit" : "good"} />}
              </dl>
            ) : (
              <p className="mt-2 text-[13px] text-oil-ink3">Venue read unavailable for {state.collateral}.</p>
            )}
            <p className="mt-3 text-[11.5px] text-oil-ink3">
              {state.collateral === "cbZEC" ? "Morpho cbZEC/USDC market read live" : source === "live" ? "Aave read live" : `Snapshot ${market.readAt.slice(0, 10)}`} · forecast {forecast.source}
            </p>
          </aside>
        )}
      </div>
    </div>
  );
}

function P({ k, v, tone }: { k: string; v: string; tone?: "good" | "crit" }) {
  return (
    <div className="flex justify-between py-1.5">
      <dt className="text-oil-ink2">{k}</dt>
      <dd className={`font-semibold ${tone === "good" ? "text-status-good" : tone === "crit" ? "text-status-crit" : ""}`}>{v}</dd>
    </div>
  );
}
