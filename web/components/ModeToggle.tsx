"use client";

import { motion } from "motion/react";
import { useMode, type Mode } from "@/lib/mode";

/** Simple / Advanced — the product-wide toggle. Simple is the guided path; Advanced is the full suite. */
export default function ModeToggle() {
  const { mode, setMode } = useMode();
  const opt = (m: Mode, label: string) => (
    <button
      type="button"
      role="radio"
      aria-checked={mode === m}
      onClick={() => setMode(m)}
      className={`relative rounded-lg px-2.5 py-1 text-[12.5px] font-semibold transition-colors ${mode === m ? "text-oil-ink" : "text-oil-ink2 hover:text-oil-ink"}`}
      data-testid={`mode-${m}`}
    >
      {mode === m && <motion.span layoutId="mode-pill" aria-hidden className="absolute inset-0 -z-10 rounded-lg bg-oil-surface2 shadow" transition={{ type: "spring", bounce: 0.2, duration: 0.4 }} />}
      {label}
    </button>
  );
  return (
    <div className="isolate inline-flex gap-0.5 rounded-[11px] border border-oil-line bg-oil-bg2 p-0.5" role="radiogroup" aria-label="Simple or Advanced" title="Simple: the guided path with one recommended strategy. Advanced: every pool, custom width and delay, spot, claim / unwind / keeper controls, raw position data.">
      {opt("simple", "Simple")}
      {opt("advanced", "Advanced")}
    </div>
  );
}
