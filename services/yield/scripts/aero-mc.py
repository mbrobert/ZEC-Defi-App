#!/usr/bin/env python3
"""σ and the Monte-Carlo calibration for the Aero USDC/cbZEC pool's range presets (MASTER-PLAN 7b-2, D24, D25).

    python3 services/yield/scripts/aero-mc.py [--paths 6000] [--seed 7] [--write]

Inputs (both read, nothing typed):
  docs/research/aero-usdc-cbzec-pool-hourly-2026-11-26.json   874 hourly slot0() reads (VERIFIED-BASE-FACTS Addendum 26 §6)
  services/yield/samples/aero-time-in-range.json              the four preset widths (from @zyo/shared AERO_RANGE_PRESETS)
  services/yield/samples/model-inputs.json                    Oilskin's performance fee on rewards (`fees.performanceBps`)
Output (--write): services/yield/samples/aero-mc-calibration.json

σ. The pool's own price, log p = −tick · ln 1.0001 (+ a constant), between consecutive samples: the zero-mean,
time-weighted estimate σ² = Σ r² ÷ Σ Δt (Δt in years), so the one 14,628 s gap counts for its length. Zero-mean
because the simulation is zero-drift (a month in which ZEC fell by almost half would otherwise carry the fall
into σ as if it were noise, or into a drift the forecast would then extrapolate). A daily-sampled σ is printed
beside it as a check on the hourly estimate's microstructure noise; the hourly one is what is used.

Calibration. `lpsim_core.simulate` (the engine simulator's own core, unchanged) at σ, for each preset's half
width, over one year and over 30 days (D38: the preset boxes show both), with a rebalance delay longer than the
horizon so no path ever re-centres: an Aero position keeps the range
it was opened with (D25). Two coefficients per width make the LP outcome exact at any emissions rate:
    mcLpNet = netEmissionsPct × inRangeEmissionsFactor + mcDragPct
(the same affine identity lp-sim.py documents; checked here against a direct run at a stated rate). With no
re-centring there is no swap and so no fee or slippage term. A reading of one month's volatility, not a forecast.
"""
import argparse, datetime, json, math, os, sys, zlib

from lpsim_core import H, half_width, simulate

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
SERIES = os.path.join(ROOT, "docs/research/aero-usdc-cbzec-pool-hourly-2026-11-26.json")
TIR = os.path.join(ROOT, "services/yield/samples/aero-time-in-range.json")
INPUTS = os.path.join(ROOT, "services/yield/samples/model-inputs.json")
OUT = os.path.join(ROOT, "services/yield/samples/aero-mc-calibration.json")
YEAR = 31_536_000
LN_TICK = math.log(1.0001)
POOL_ID = "aero-xyz-usdc-cbzec"
# The founder's two horizons for the Aero preset boxes (D38, 2026-11-27): one year, and 30 days.
THIRTY_DAYS_H = 30 * 24
# A direct run at this in-range emissions rate must equal rate × factor to float precision (the affine check).
CHECK_APR_PCT = 50.0
AFFINE_TOLERANCE_PCT = 0.01

ap = argparse.ArgumentParser()
ap.add_argument("--paths", type=int, default=6000)
ap.add_argument("--seed", type=int, default=7)
ap.add_argument("--write", action="store_true")
args = ap.parse_args()

series = json.load(open(SERIES))
tir = json.load(open(TIR))
fees = json.load(open(INPUTS))["fees"]
if series["pool"].lower() != tir["pool"].lower():
    sys.exit(f"the series ({series['pool']}) and the time-in-range file ({tir['pool']}) name different pools")
samples = [(ts, tick) for _block, ts, tick, _sqrt in series["samples"]]


def sigma_from(points):
    num = 0.0
    years = 0.0
    for (t0, k0), (t1, k1) in zip(points, points[1:]):
        r = -(k1 - k0) * LN_TICK
        num += r * r
        years += (t1 - t0) / YEAR
    return math.sqrt(num / years)


sigma_hourly = sigma_from(samples)
daily = [samples[0]]
for ts, tick in samples[1:]:
    if ts - daily[-1][0] >= 86_400:
        daily.append((ts, tick))
sigma_daily = sigma_from(daily)


def cell_seed(key):
    return (args.seed * 1_000_003 + zlib.crc32(f"{POOL_ID}|{key}".encode())) % (2**32)


def static_run(w, seed, hours):
    """One horizon, the range never re-centred (D25), with the affine identity checked."""
    probe = simulate(sigma_hourly, w, H + 1, CHECK_APR_PCT, 0, seed, args.paths, hours=hours)
    if probe["rebalancesPerYear"] != 0:
        sys.exit("a path re-centred; the static-range run is wrong")
    gap = abs(probe["emissionsGrossPct"] - CHECK_APR_PCT * probe["inRangeEmissionsFactor"])
    if gap > AFFINE_TOLERANCE_PCT:
        sys.exit(f"emissions at {CHECK_APR_PCT} % differ from rate × factor by {gap:.4f} pt over {hours} h")
    return probe


cells = []
for p in tir["presets"]:
    bps = p["rangeWidthBps"]
    w = half_width(bps)
    seed = cell_seed(p["preset"])
    probe = static_run(w, seed, H)
    seed30 = cell_seed(f"{p['preset']}|30d")
    short = static_run(w, seed30, THIRTY_DAYS_H)
    cells.append({
        "poolId": POOL_ID,
        "preset": p["preset"],
        "rangeWidthBps": bps,
        "halfWidth": w,
        "sigma": sigma_hourly,
        "inRangeEmissionsFactor": probe["inRangeEmissionsFactor"],
        "mcDragPct": probe["dragPct"]["mean"],
        "mcDragP10Pct": probe["dragPct"]["p10"],
        "mcDragP90Pct": probe["dragPct"]["p90"],
        "timeInRange": probe["timeInRange"],
        "seed": seed,
        # Over 30 days, NOT annualised: the factor is the fraction of a year's in-range emissions earned in the 30
        # days (so net% × factor + drag is the 30-day return), the drag is the LP against holding at day 30.
        "thirtyDays": {
            "horizonDays": 30,
            "inRangeEmissionsFactor": short["inRangeEmissionsFactor"],
            "mcDragPct": short["dragPct"]["mean"],
            "mcDragP10Pct": short["dragPct"]["p10"],
            "mcDragP90Pct": short["dragPct"]["p90"],
            "timeInRange": short["timeInRange"],
            "seed": seed30,
        },
    })

w = series["samples"]
out = {
    "generatedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds"),
    "pool": series["pool"],
    "poolId": POOL_ID,
    "sigma": {
        "value": sigma_hourly,
        "dailyCheck": sigma_daily,
        "method": "zero-mean, time-weighted: sqrt(Σ r² ÷ Σ Δt in years) over consecutive hourly samples of log p = −tick·ln 1.0001; dailyCheck is the same over samples ≥ 24 h apart",
        "series": "docs/research/aero-usdc-cbzec-pool-hourly-2026-11-26.json",
        "fromBlock": w[0][0],
        "toBlock": w[-1][0],
        "from": datetime.datetime.fromtimestamp(w[0][1], datetime.timezone.utc).isoformat(),
        "to": datetime.datetime.fromtimestamp(w[-1][1], datetime.timezone.utc).isoformat(),
        "days": round((w[-1][1] - w[0][1]) / 86_400, 2),
        "samples": len(w),
    },
    "method": "lpsim_core.simulate: zero-drift GBM at σ, hourly, over one year and (in each cell's `thirtyDays`) over 30 days (D38), the range kept as opened (no re-centring, D25). Over 30 days the numbers are a 30-day return, not annualised. mcLpNet = netEmissionsPct × inRangeEmissionsFactor + mcDragPct (affine in the emissions rate; checked against a direct run at 50 %). mcDragPct is the mean of LP value ÷ holding the deposit's two tokens − 1 at year end; p10/p90 its spread. A reading of one month's volatility, not a forecast (D4).",
    "performanceBps": fees["performanceBps"],
    "paths": args.paths,
    "seed": args.seed,
    "horizonDays": 365,
    "cells": cells,
}
print(json.dumps({"sigma": out["sigma"]["value"], "dailyCheck": sigma_daily, "cells": [{k: c[k] for k in ("preset", "rangeWidthBps", "inRangeEmissionsFactor", "mcDragPct", "timeInRange", "thirtyDays")} for c in cells]}, indent=1))
if args.write:
    with open(OUT, "w") as f:
        f.write(json.dumps(out, indent=2) + "\n")
    print(f"wrote {OUT}", file=sys.stderr)
