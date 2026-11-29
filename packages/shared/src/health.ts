/**
 * Health-factor ladder — ONE source for the keeper, web, and prototypes.
 *
 * Every number a surface shows about health is derived from these constants
 * and from the venue's live liquidation threshold. No surface may type an HF,
 * an LTV cap, or a "±" of its own.
 */

/**
 * The registry's entry health-factor floor as DEPLOYED (`CollateralRegistry.entryHfFloorWad`),
 * and the shared default wherever a surface has no registry read. The venue refuses a borrow
 * that would open under it. Since 2026-09-12 (BUILD-PLAN D7, step A4) this is the SLIDER'S
 * MINIMUM, not the product's one setting: the user chooses any entry HF at or above it and the
 * ladder is derived from that choice (`ladderFor`). The number is the founder's: **1.13** since 2026-11-28
 * (MASTER-PLAN Next up 89, "lower toward Aave": the lowest entry four rungs fit above 1.05 a hysteresis apart);
 * it was 1.25 from 2026-09-12 (BUILD-PLAN §2b). It is the deploy default of
 * `CollateralRegistry.entryHfFloorWad` and the Solana program's `ENTRY_HF_FLOOR_BPS`; every consumer
 * that can read the registry's live value does, and takes the floor as a parameter otherwise.
 */
export const ENTRY_HF_FLOOR = 1.13;

/**
 * The hysteresis SCALE: 0.05 at a 1.55 entry, from which `hysteresisFor(entryHf)` scales with the
 * buffer (max(0.02, 0.05 × (e − 1) ÷ 0.55)). The ladder's actual hysteresis at any entry — the
 * floor's included — is `hysteresisFor`; at the 1.13 floor (and at 1.25) it is the 0.02 minimum.
 */
export const HF_HYSTERESIS = 0.05;

// ---------------------------------------------------------------------------
// The derived ladder (BUILD-PLAN-2026-09-12 §2b, decision D7)
// ---------------------------------------------------------------------------

/**
 * How far below the chosen entry HF `e` each rung sits, as a share of the buffer (e − 1):
 * rung = 1 + (e − 1) × k. At e = 1.55 this reproduces the ladder the product has always run
 * (1.50 / 1.35 / 1.20 / 1.05).
 */
export const LADDER_RUNG_FACTORS: Readonly<Record<HfRungId, number>> = Object.freeze({ warn: 0.91, repay: 0.64, derisk: 0.36, emergency: 0.09 });
/** The emergency rung is never below this, whatever the entry HF. */
export const EMERGENCY_HF_MIN = 1.05;
/** Hysteresis scales with the buffer — 0.05 at the 1.55 floor — and never falls under this. */
export const HF_HYSTERESIS_MIN = 0.02;
/** The buffer (e − 1) at which the hysteresis is HF_HYSTERESIS: 1.55 − 1. */
export const HF_HYSTERESIS_SPAN = 0.55;
/**
 * Below this entry HF the four rungs cannot fit under the entry a hysteresis apart above the 1.05 emergency
 * minimum (1.05 + 3 × 0.02 = 1.11 for the warn rung, which must sit under the entry); `ladderFor` refuses rather
 * than emits a ladder that is born fired. A registry floor must sit at or above it. 1.10 until 2026-11-28, when
 * rungs were only kept 0.01 apart (Next up 89).
 */
export const MIN_LADDER_ENTRY_HF = 1.13;
/**
 * The entry HF above which the ACTING rungs stop deriving (founder's decision D10, 2026-09-13).
 *
 * The rungs are `1 + (e − 1) × k`, so they scale with the entry without limit. That is right near
 * the floor — a 1.25 opener's repay at 1.16 really is close to liquidation — and wrong far from it.
 * At an entry of 78 (a large deposit against a token borrow, which the slider allows: its left-hand
 * end is "borrow nothing") the rule put repay at 50.28 and derisk at 28.72, so the keeper would
 * spend the owner's USDC and close their liquidity position on something fifty times clear of
 * liquidation. Above this cap, `repay` / `derisk` / `emergency` are the cap's rungs.
 *
 * `warn` is NOT capped: it only notifies, and telling a conservative owner that their position has
 * moved a long way from where they opened it is exactly what they asked for.
 */
export const MAX_LADDER_ENTRY_HF = 2.0;
/** The two quick-click marks on the slider (BUILD-PLAN D7). Marks, not modes: any HF ≥ the floor is allowed. */
export const HF_MARKS: readonly { id: "sheltered" | "expert"; hf: number; label: string }[] = Object.freeze([
  { id: "sheltered", hf: 1.55, label: "Sheltered" },
  { id: "expert", hf: 1.3, label: "Expert" },
]);

/**
 * hysteresis(e) = max(0.02, 0.05 × (e − 1) ÷ 0.55), to two decimals, halves UP — the rule the chains run in
 * integers (`hysteresisBpsFor`, the Solana program's `hysteresis_bps_for`, `PerpHealthLib.hysteresisBps`).
 *
 * The nudge is what makes "halves up" true in floating point. At an entry such as 1.2750 the exact value is
 * 0.025, but 0.05 × 0.275 ÷ 0.55 evaluates to 0.024999…, which rounded DOWN to 0.02 while the chain said 0.03
 * (AUDIT-2026-11-16 K-L1: every disarm level of that ladder was 0.01 low on any surface using this function).
 * On the basis-point grid the nearest non-tie is 1/1100 of a cent away, so 1e-9 can only ever move a tie.
 */
export function hysteresisFor(entryHf: number): number {
  assertEntryHf(entryHf);
  return round2(Math.max(HF_HYSTERESIS_MIN, (HF_HYSTERESIS * (entryHf - 1)) / HF_HYSTERESIS_SPAN) + 1e-9);
}

export type HfRungId = "warn" | "repay" | "derisk" | "emergency";

export interface HfRung {
  id: HfRungId;
  /** Trigger when HF < hf. */
  hf: number;
  /** Consider the rung cleared when HF >= disarmHf (= hf + hysteresisFor(entryHf)). */
  disarmHf: number;
  /** 1 = mildest … 4 = most severe. */
  severity: 1 | 2 | 3 | 4;
  /** What the keeper does at this rung. */
  action: "notify" | "repay" | "derisk" | "emergency-unwind";
  label: string;
}

function round2(x: number): number {
  return Math.round(x * 100) / 100;
}

const RUNG_SHAPE: readonly { id: HfRungId; severity: HfRung["severity"]; action: HfRung["action"]; label: string }[] = Object.freeze([
  { id: "warn", severity: 1, action: "notify", label: "Warning" },
  { id: "repay", severity: 2, action: "repay", label: "Repay" },
  { id: "derisk", severity: 3, action: "derisk", label: "De-risk" },
  { id: "emergency", severity: 4, action: "emergency-unwind", label: "Emergency" },
]);

function assertEntryHf(entryHf: number): void {
  if (typeof entryHf !== "number" || !Number.isFinite(entryHf) || entryHf < MIN_LADDER_ENTRY_HF) {
    throw new RangeError(`entryHf must be a finite number ≥ ${MIN_LADDER_ENTRY_HF}, got ${String(entryHf)}`);
  }
}

/**
 * The ladder for a position opened at `entryHf` (BUILD-PLAN-2026-09-12 §2b):
 *   rung = 1 + (e − 1) × k, k = 0.91 / 0.64 / 0.36 / 0.09; emergency ≥ 1.05;
 *   disarm = rung + hysteresisFor(e).
 * Rungs are kept strictly decreasing and at least one acting hysteresis apart — the clamp on emergency can
 * lift it to a rung above it at a low entry HF, in which case each rung above is lifted to sit
 * `hysteresisFor(min(e, 2.0))` higher than the next (Next up 89, 2026-11-28; it was 0.01, which left a rung
 * and its neighbour's disarm crossable by one feed step below an entry of about 1.18).
 * Ordered mildest → most severe; frozen. `ladderFor(ENTRY_HF_FLOOR)` is `HF_LADDER`.
 */
export function ladderFor(entryHf: number): readonly HfRung[] {
  assertEntryHf(entryHf);
  // D10: the acting rungs derive from the entry, capped; `warn` (notify only) derives from it uncapped.
  const acting = Math.min(entryHf, MAX_LADDER_ENTRY_HF);
  const hWarn = hysteresisFor(entryHf);
  const hActing = hysteresisFor(acting);
  // Halves up, as the integer rule does (review of f2b6bb2: at 35.50 the warn rung's 32.395 rounded down in floating
  // point); on the bp grid the nearest non-tie is far further than 1e-9 from a half cent.
  const raw = RUNG_SHAPE.map((sh) => round2(1 + ((sh.id === "warn" ? entryHf : acting) - 1) * LADDER_RUNG_FACTORS[sh.id] + 1e-9));
  const hf: number[] = new Array(raw.length);
  // most severe first: the emergency floor, then each milder rung at least one acting hysteresis above the next
  hf[raw.length - 1] = Math.max(raw[raw.length - 1]!, EMERGENCY_HF_MIN);
  for (let i = raw.length - 2; i >= 0; i--) hf[i] = round2(Math.max(raw[i]!, hf[i + 1]! + hActing));
  if (!(hf[0]! < entryHf)) {
    throw new RangeError(`ladderFor(${entryHf}): the warn rung (${hf[0]}) would not sit below the entry — the buffer is too thin for four rungs`);
  }
  return Object.freeze(
    RUNG_SHAPE.map((sh, i) =>
      Object.freeze({
        id: sh.id,
        hf: hf[i]!,
        disarmHf: round2(hf[i]! + (sh.id === "warn" ? hWarn : hActing)),
        severity: sh.severity,
        action: sh.action,
        label: sh.label,
      })
    )
  );
}

/**
 * The floor's ladder — `ladderFor(1.13)` = warn 1.12 / repay 1.09 / derisk 1.07 / emergency 1.05,
 * hysteresis 0.02 — what a position whose entry HF is not recorded runs on, and what the Solana
 * program's generated `ladder.rs` pins. `rungFor` (without a ladder) returns the MOST severe rung
 * of THIS ladder whose threshold the HF is below.
 */
export const HF_LADDER: readonly HfRung[] = ladderFor(ENTRY_HF_FLOOR);

/**
 * A health factor wad (1e18) as the number the ladder math runs on, truncated to four decimals.
 * The keeper reads `StrategyRouter.entryHfWad(account)` through this: 1.55008e18 (the 1.55 slider
 * choice after the LTV was floored to whole bps) → 1.55, and `ladderFor` rounds each rung to two.
 */
export function hfFromWad(wad: bigint): number {
  if (typeof wad !== "bigint" || wad < 0n) throw new RangeError(`hfFromWad: expected a non-negative bigint, got ${String(wad)}`);
  return Number(wad / 10n ** 14n) / 1e4;
}

/**
 * A registry FLOOR wad as a number, rounded UP to four decimals (AUDIT-2026-11-22 SY-3). `hfFromWad` truncates,
 * which is right for an entry the ladder derives from and wrong for a floor: a truncated floor is lower than the
 * chain's, so an LTV offered from it can be one the registry refuses. Rounded up, every offer is at or under
 * `CollateralRegistry.maxOfferedLtvBps`.
 */
export function hfFloorFromWad(wad: bigint): number {
  if (typeof wad !== "bigint" || wad < 0n) throw new RangeError(`hfFloorFromWad: expected a non-negative bigint, got ${String(wad)}`);
  const unit = 10n ** 14n;
  return Number((wad + unit - 1n) / unit) / 1e4;
}

export function rungById(id: HfRungId, ladder: readonly HfRung[] = HF_LADDER): HfRung {
  const r = ladder.find((x) => x.id === id);
  if (!r) throw new Error(`Unknown rung: ${id}`);
  return r;
}

/** The identity the slider runs on: LTV at entry = LT ÷ HF, floored to whole bps. */
export function ltvForEntryHfBps(ltBps: number, entryHf: number): number {
  assertBps(ltBps, "ltBps");
  if (typeof entryHf !== "number" || !Number.isFinite(entryHf) || entryHf < 1) throw new RangeError(`entryHf must be a finite number ≥ 1, got ${String(entryHf)}`);
  return Math.floor(ltBps / entryHf);
}

/** The collateral price fall that reaches HF 1 from an entry at `entryHf`: 100 × (1 − 1 ÷ HF), percent. */
export function drawdownToLiquidationPct(entryHf: number): number {
  if (typeof entryHf !== "number" || !Number.isFinite(entryHf) || entryHf < 1) throw new RangeError(`entryHf must be a finite number ≥ 1, got ${String(entryHf)}`);
  return 100 * (1 - 1 / entryHf);
}

/**
 * Entry health factor for a position opened at `ltvBps` against an asset whose
 * venue liquidation threshold is `ltBps`: HF = LT / LTV.
 * Both inputs are basis points read from chain / chosen by the user.
 */
export function entryHfForLtv(ltBps: number, ltvBps: number): number {
  assertBps(ltBps, "ltBps");
  assertBps(ltvBps, "ltvBps");
  if (ltvBps === 0) return Number.POSITIVE_INFINITY;
  return ltBps / ltvBps;
}

/**
 * Most severe rung triggered by `hf`, or null when healthy (HF ≥ warn).
 *
 * Fail-closed: NaN or negative input THROWS — a keeper that cannot read the
 * health factor must not conclude "healthy". +Infinity (Aave's no-debt
 * sentinel, type(uint256).max) is healthy.
 */
export function rungFor(hf: number, ladder: readonly HfRung[] = HF_LADDER): HfRung | null {
  if (typeof hf !== "number" || Number.isNaN(hf) || hf < 0) {
    throw new TypeError(`rungFor: unreadable health factor ${String(hf)} — fail closed`);
  }
  let hit: HfRung | null = null;
  for (const r of ladder) {
    if (hf < r.hf) hit = r;
  }
  return hit;
}

/**
 * Hysteresis: a rung that has fired stays armed until HF ≥ its disarmHf.
 * Returns true when the rung may be considered cleared.
 */
export function isRungCleared(rung: HfRung | HfRungId, hf: number, ladder: readonly HfRung[] = HF_LADDER): boolean {
  const r = typeof rung === "string" ? rungById(rung, ladder) : rung;
  if (typeof hf !== "number" || Number.isNaN(hf)) return false; // fail closed
  return hf >= r.disarmHf;
}

/**
 * Percentage price drop (of the collateral, vs. the borrowed stable) at which
 * HF reaches 1.0 and liquidation begins: 1 − LTV/LT.
 * Returns a percentage (e.g. 35.9 for 35.9%). 100 when there is no debt.
 */
export function liquidationDropPct(ltBps: number, ltvBps: number): number {
  assertBps(ltBps, "ltBps");
  assertBps(ltvBps, "ltvBps");
  if (ltvBps === 0) return 100;
  if (ltBps === 0) return 0;
  return Math.max(0, (1 - ltvBps / ltBps) * 100);
}

/**
 * Collateral price (as a fraction of today's) at which a given rung fires:
 * price_frac = rung.hf × LTV / LT. Useful for the "warning at −x%" rows.
 * Returns a percentage drop like liquidationDropPct.
 */
export function rungDropPct(rung: HfRung | HfRungId, ltBps: number, ltvBps: number, ladder: readonly HfRung[] = HF_LADDER): number {
  const r = typeof rung === "string" ? rungById(rung, ladder) : rung;
  assertBps(ltBps, "ltBps");
  assertBps(ltvBps, "ltvBps");
  if (ltvBps === 0) return 100;
  if (ltBps === 0) return 0;
  return Math.max(0, (1 - (r.hf * ltvBps) / ltBps) * 100);
}

/**
 * The entry HF the router will record for a position opened at `ltvBps`: LT ÷ LTV truncated to four
 * decimals — the truncation `hfFromWad` applies to the record — so the ladder the wizard previews is
 * the ladder the keeper runs. +∞ at zero LTV (no debt).
 */
export function entryHfAtLtvBps(ltBps: number, ltvBps: number): number {
  const hf = entryHfForLtv(ltBps, ltvBps);
  if (!Number.isFinite(hf)) return hf;
  // In integers (review of f2b6bb2): at the 1.13 floor, LT 8475 / LTV 7500 is exactly 1.13, but the float 1.1299999…
  // truncated to 1.1299 — a stop under the floor and the ladder minimum.
  return Math.floor((ltBps * 10_000) / ltvBps) / 10_000;
}

/** The collateral price fall at which `rung` fires for a position entered at `entryHf`: 100 × (1 − rung ÷ entry), percent; 100 with no debt. */
export function rungDropPctAtHf(rung: HfRung, entryHf: number): number {
  if (typeof entryHf !== "number" || Number.isNaN(entryHf) || entryHf < 1) throw new RangeError(`entryHf must be ≥ 1, got ${String(entryHf)}`);
  if (!Number.isFinite(entryHf)) return 100;
  return Math.max(0, 100 * (1 - rung.hf / entryHf));
}

/**
 * The ladder for a recorded (or chosen) entry HF, or the floor's when there is no usable one — the
 * rule the keeper applies (`HealthMonitor.resolveLadder`): null, 0, +∞ or under MIN_LADDER_ENTRY_HF
 * → HF_LADDER, `derived: false`. Never throws: a dashboard must render.
 */
export function ladderForRecorded(entryHf: number | null | undefined): { ladder: readonly HfRung[]; derived: boolean } {
  if (typeof entryHf !== "number" || !Number.isFinite(entryHf) || entryHf < MIN_LADDER_ENTRY_HF) return { ladder: HF_LADDER, derived: false };
  try {
    return { ladder: ladderFor(entryHf), derived: true };
  } catch {
    return { ladder: HF_LADDER, derived: false };
  }
}

export function assertBps(value: number, name: string): void {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 10_000) {
    throw new RangeError(`${name} must be an integer in [0, 10000] bps, got ${String(value)}`);
  }
}

// ---------------------------------------------------------------------------
// The integer twin of `ladderFor` (the Solana program's rule) and the cross-chain reserve (D6)
// ---------------------------------------------------------------------------

/** `LADDER_RUNG_FACTORS` as whole percents, the form the Solana program's generated constants carry. */
export const LADDER_RUNG_FACTORS_PCT: readonly number[] = Object.freeze(RUNG_SHAPE.map((sh) => Math.round(LADDER_RUNG_FACTORS[sh.id] * 100)));
/** `EMERGENCY_HF_MIN`, `HF_HYSTERESIS_MIN`, `HF_HYSTERESIS` and `HF_HYSTERESIS_SPAN` in basis points of 1.0. */
export const EMERGENCY_HF_MIN_BPS = Math.round(EMERGENCY_HF_MIN * 10_000);
export const HF_HYSTERESIS_MIN_BPS = Math.round(HF_HYSTERESIS_MIN * 10_000);
export const HF_HYSTERESIS_SCALE_BPS = Math.round(HF_HYSTERESIS * 10_000);
export const HF_HYSTERESIS_SPAN_BPS = Math.round(HF_HYSTERESIS_SPAN * 10_000);
/** `MAX_LADDER_ENTRY_HF` in basis points of 1.0 — the cap the Solana program applies to the acting rungs. */
export const MAX_LADDER_ENTRY_HF_BPS = Math.round(MAX_LADDER_ENTRY_HF * 10_000);

/** A health factor in basis points of 1.0 (12_500 = 1.25), the unit every on-chain rung is compared in. */
export interface HfRungBps {
  id: HfRungId;
  hfBps: number;
  disarmHfBps: number;
  severity: HfRung["severity"];
}

/** Round a value in hundredths of a basis point to the nearest 100 bps (0.01 HF), halves up — `round2` in integers. */
function roundTo100Bps(hundredthsOfBps: number): number {
  return Math.floor((hundredthsOfBps + 5_000) / 10_000) * 100;
}

/**
 * `hysteresisFor` in integers: max(HF_HYSTERESIS_MIN, HF_HYSTERESIS × (e − 1) ÷ HF_HYSTERESIS_SPAN), to
 * 0.01. Inputs and output in basis points. The Solana program (`health.rs`) implements exactly this; the
 * seam test walks every entry from 1.13 to 5.00 asserting it equals `hysteresisFor`.
 */
export function hysteresisBpsFor(entryHfBps: number): number {
  assertEntryHfBps(entryHfBps);
  const scaled = Math.floor((HF_HYSTERESIS_SCALE_BPS * 100 * (entryHfBps - 10_000)) / HF_HYSTERESIS_SPAN_BPS);
  return roundTo100Bps(Math.max(HF_HYSTERESIS_MIN_BPS * 100, scaled));
}

function assertEntryHfBps(entryHfBps: number): void {
  if (!Number.isInteger(entryHfBps) || entryHfBps < MIN_LADDER_ENTRY_HF * 10_000) {
    throw new RangeError(`entryHfBps must be an integer ≥ ${MIN_LADDER_ENTRY_HF * 10_000}, got ${String(entryHfBps)}`);
  }
}

/**
 * `ladderFor` in integers, the rule the Solana program derives a position's rungs with
 * (`SOLANA-ARCHITECTURE.md` §14.2):
 *   raw_i  = 1_000_000 + (e − 10_000) × k_i            (hundredths of a bp; k in whole percents)
 *   rung_i = round to 100 bps; emergency ≥ EMERGENCY_HF_MIN_BPS; each milder rung ≥ the next + the acting
 *            hysteresis (hysteresisBpsFor(min(e, MAX_LADDER_ENTRY_HF_BPS)); +100 until 2026-11-28);
 *   disarm = rung + hysteresisBpsFor(e).
 * Never carries a float: a consumer that has the entry HF as a number uses `ladderFor`; one that has
 * it as bps (a chain record) uses this, and the two agree rung for rung (health.test.ts).
 */
export function ladderBpsFor(entryHfBps: number): readonly HfRungBps[] {
  assertEntryHfBps(entryHfBps);
  // D10, in integers: warn derives from the entry, the acting rungs from min(entry, cap).
  const actingBps = Math.min(entryHfBps, MAX_LADDER_ENTRY_HF_BPS);
  const hWarn = hysteresisBpsFor(entryHfBps);
  const hActing = hysteresisBpsFor(actingBps);
  const raw = LADDER_RUNG_FACTORS_PCT.map((k, i) => roundTo100Bps(1_000_000 + ((i === 0 ? entryHfBps : actingBps) - 10_000) * k));
  const hf: number[] = new Array(raw.length);
  hf[raw.length - 1] = Math.max(raw[raw.length - 1]!, EMERGENCY_HF_MIN_BPS);
  for (let i = raw.length - 2; i >= 0; i--) hf[i] = Math.max(raw[i]!, hf[i + 1]! + hActing);
  if (!(hf[0]! < entryHfBps)) {
    throw new RangeError(`ladderBpsFor(${entryHfBps}): the warn rung (${hf[0]}) would not sit below the entry`);
  }
  return Object.freeze(
    RUNG_SHAPE.map((sh, i) => Object.freeze({ id: sh.id, hfBps: hf[i]!, disarmHfBps: hf[i]! + (i === 0 ? hWarn : hActing), severity: sh.severity }))
  );
}

/**
 * The cross-chain reserve as a share of the debt (BUILD-PLAN D6; `SOLANA-ARCHITECTURE.md` §14.3): the USDC
 * that lifts the health factor from the repay rung to its disarm level with no collateral change —
 * (disarm₂ − rung₂) ÷ disarm₂. At the 1.625 entry Kamino's 40 % cap implies: (1.46 − 1.40) ÷ 1.46 = 4.11 %.
 */
export function reserveFractionFor(entryHf: number): number {
  const repay = rungById("repay", ladderFor(entryHf));
  return (repay.disarmHf - repay.hf) / repay.disarmHf;
}

/**
 * The share of a loan that does NOT go into the pool. A cross-chain loop (the loan on Kamino, the pool on
 * Base) holds `reserveFractionFor(entryHf)` of the debt back on Solana, idle, so the repay rung stays atomic;
 * an ordinary Base position deploys all of it. Entries under `MIN_LADDER_ENTRY_HF` have no ladder — the
 * forecast refuses them elsewhere — and are priced with the minimum's reserve rather than thrown on.
 */
export function idleReserveFractionFor(borrowVenue: string | null | undefined, entryHf: number): number {
  if (borrowVenue !== "kamino" || !Number.isFinite(entryHf)) return 0;
  return reserveFractionFor(Math.max(entryHf, MIN_LADDER_ENTRY_HF));
}

/**
 * The whole position's forecast net, percent a year on the collateral's value — the ONE identity the yield
 * service and the web both use (AUDIT-2026-11-16 Y-A: they each carried their own, and both let the reserve
 * earn the pool's rate):
 *
 *   supply + LTV × ((1 − R) × lpNet − borrow)
 *
 * The borrow rate is paid on the whole loan; the pool's net is earned only on the part that is deployed.
 * `reserveFraction` R is `idleReserveFractionFor(...)`: 0 on Base, the rung-2 reserve for a cross-chain loop.
 */
export function positionNetPct(collateralSupplyAprPct: number, ltvBps: number, lpNetPct: number, borrowAprPct: number, reserveFraction = 0): number {
  if (!(reserveFraction >= 0 && reserveFraction <= 1)) throw new RangeError(`reserveFraction must be in [0, 1], got ${String(reserveFraction)}`);
  return collateralSupplyAprPct + (ltvBps / 10_000) * ((1 - reserveFraction) * lpNetPct - borrowAprPct);
}

/**
 * The reserve in loan-token base units for a debt in base units, rounded UP — the number the Solana program
 * computes from its bps ladder (`ceil(D × (disarm₂ − rung₂) / disarm₂)`) and refuses a burn under. Takes the
 * entry in bps so the arithmetic is the chain's, exactly.
 */
export function reserveUnitsFor(debtUnits: bigint, entryHfBps: number): bigint {
  if (typeof debtUnits !== "bigint" || debtUnits < 0n) throw new RangeError(`debtUnits must be a non-negative bigint, got ${String(debtUnits)}`);
  const repay = ladderBpsFor(entryHfBps)[1]!;
  const num = debtUnits * BigInt(repay.disarmHfBps - repay.hfBps);
  const den = BigInt(repay.disarmHfBps);
  return (num + den - 1n) / den;
}
