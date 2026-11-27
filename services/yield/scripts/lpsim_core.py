"""The concentrated-LP Monte Carlo both simulators run (MASTER-PLAN 7b-2 moved it here unchanged from lp-sim.py).

lp-sim.py prices the engine's re-centring positions with it over one year; aero-mc.py prices Aero's static ranges
(D25: no re-ranging) by passing a rebalance delay longer than the horizon, so no path ever re-centres, over one
year and over 30 days (D38).
"""
import math

import numpy as np

H = 8760  # hourly steps in one year
SLIPPAGE = 0.0005  # extra cost on the swapped half at a rebalance


def half_width(bps):  # audit FACT 3 — exact, never bps/200
    return math.exp(bps * math.log(1.0001) / 2) - 1


def f_width(w):  # value per unit liquidity per sqrt(P) for a centered ±w range
    return 2 - math.sqrt(1 - w) - 1 / math.sqrt(1 + w)


def simulate(sigma, w, delay_h, apr_in_range_pct, fee_bps, seed, paths, slippage=SLIPPAGE, hours=H):
    """`hours` is the horizon in hourly steps (default one year, as lp-sim.py has always run). The emissions
    accumulators stay per YEAR (r/H an hour), so over a shorter horizon `inRangeEmissionsFactor` is the fraction
    of a year's in-range emissions actually earned and `emissionsGrossPct` the return over that horizon, not an
    annualised one; `timeInRange` is the share of the horizon in range."""
    dt = 1 / H
    rng = np.random.default_rng(seed)
    z = rng.standard_normal((paths, hours))
    logp = np.cumsum(-0.5 * sigma**2 * dt + sigma * math.sqrt(dt) * z, axis=1)
    P = np.exp(logp)
    V0 = 1.0
    pa = np.full(paths, 1 - w); pb = np.full(paths, 1 + w)
    sp = np.sqrt(np.ones(paths))
    L = np.full(paths, V0 / (sp * f_width(w)))
    x = L * (1 / sp - 1 / np.sqrt(pb)); y = L * (sp - np.sqrt(pa))
    hold_x = x.copy(); hold_y = y.copy()
    out_hours = np.zeros(paths); in_range_h = np.zeros(paths)
    rebalances = np.zeros(paths); emissions = np.zeros(paths)
    # The value-weighted in-range fraction: Σ_t 1{in range}·mintValue_t / H.
    # Emissions at ANY rate r are exactly r × this, which is what makes the
    # two-coefficient calibration exact rather than fitted.
    in_range_value = np.zeros(paths)
    mint_value = np.full(paths, V0)
    cost = (fee_bps / 10_000 + slippage) * 0.5
    for t in range(hours):
        p = P[:, t]
        inr = (p >= pa) & (p <= pb)
        in_range_h += inr
        in_range_value += np.where(inr, mint_value / H, 0.0)
        emissions += np.where(inr, apr_in_range_pct / 100 * mint_value / H, 0.0)
        out_hours = np.where(inr, 0.0, out_hours + 1)
        need = out_hours >= delay_h
        if need.any():
            idx = np.nonzero(need)[0]
            pp = p[idx]; spp = np.sqrt(pp)
            xa = np.where(pp <= pa[idx], L[idx] * (1 / np.sqrt(pa[idx]) - 1 / np.sqrt(pb[idx])), 0.0)
            ya = np.where(pp >= pb[idx], L[idx] * (np.sqrt(pb[idx]) - np.sqrt(pa[idx])), 0.0)
            V = (xa * pp + ya) * (1 - cost)
            pa[idx] = pp * (1 - w); pb[idx] = pp * (1 + w)
            L[idx] = V / (spp * f_width(w)); mint_value[idx] = V
            out_hours[idx] = 0; rebalances[idx] += 1
    p = P[:, -1]
    sp = np.sqrt(np.clip(p, pa, pb))
    lp_val = (L * (1 / sp - 1 / np.sqrt(pb))) * p + L * (sp - np.sqrt(pa))
    hodl_val = hold_x * p + hold_y
    drag = lp_val / hodl_val - 1
    return {
        "timeInRange": float(in_range_h.mean() / hours),
        "rebalancesPerYear": float(rebalances.mean()),
        "inRangeEmissionsFactor": float(in_range_value.mean()),
        "dragPct": {"mean": float(drag.mean() * 100), "p10": float(np.percentile(drag, 10) * 100), "p90": float(np.percentile(drag, 90) * 100)},
        "emissionsGrossPct": float(emissions.mean() * 100),
    }
