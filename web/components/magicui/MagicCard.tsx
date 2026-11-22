"use client";

import { useCallback, type PointerEvent, type ReactNode } from "react";
import { motion, useMotionTemplate, useMotionValue } from "motion/react";

/**
 * A tile whose border lights up in brass where the pointer is, with a faint glow inside. From Magic
 * UI's Magic Card (https://magicui.design/docs/components/magic-card, MIT), gradient mode only, with
 * the shadcn theme variables replaced by the Oilcloth tokens (tailwind.config.ts). Pointer position
 * lives in motion values, so moving the mouse never re-renders React.
 */
export function MagicCard({
  children,
  className = "",
  size = 220,
  from = "#DDB56A",
  to = "#B0863A",
  surface = "#171E12",
  line = "#333C2A",
  rounded = "rounded-xl",
  testId,
  innerClassName = "",
}: {
  children: ReactNode;
  className?: string;
  size?: number;
  from?: string;
  to?: string;
  surface?: string;
  line?: string;
  /** Tailwind radius class; passed separately so it never fights a second radius class. */
  rounded?: string;
  testId?: string;
  /** Layout classes for the content wrapper (e.g. `space-y-4`), which sits inside the lit border. */
  innerClassName?: string;
}) {
  const x = useMotionValue(-size);
  const y = useMotionValue(-size);
  const onMove = useCallback(
    (e: PointerEvent<HTMLDivElement>) => {
      const r = e.currentTarget.getBoundingClientRect();
      x.set(e.clientX - r.left);
      y.set(e.clientY - r.top);
    },
    [x, y],
  );
  const reset = useCallback(() => {
    x.set(-size);
    y.set(-size);
  }, [x, y, size]);

  const border = useMotionTemplate`linear-gradient(${surface} 0 0) padding-box, radial-gradient(${size}px circle at ${x}px ${y}px, ${from}, ${to}, ${line} 100%) border-box`;
  const glow = useMotionTemplate`radial-gradient(${size}px circle at ${x}px ${y}px, rgba(205,163,85,0.09), transparent 100%)`;

  return (
    <motion.div className={`group relative isolate overflow-hidden ${rounded} border border-transparent ${className}`} data-testid={testId} onPointerMove={onMove} onPointerLeave={reset} style={{ background: border }}>
      <motion.div aria-hidden className="pointer-events-none absolute inset-px rounded-[inherit] opacity-0 transition-opacity duration-300 group-hover:opacity-100" style={{ background: glow }} />
      <div className={`relative ${innerClassName}`}>{children}</div>
    </motion.div>
  );
}
