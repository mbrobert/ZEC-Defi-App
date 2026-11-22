"use client";

import type { ReactNode } from "react";
import { motion, useReducedMotion } from "motion/react";

/**
 * Content that arrives out of a light blur. From Magic UI's Blur Fade
 * (https://magicui.design/docs/components/blur-fade, MIT), trimmed to what the home page uses: a
 * page-load entrance with a delay, so a few siblings can arrive in sequence. Used once, on the
 * hero — one orchestrated moment, not an entrance on every section. Reduced motion: shown at once.
 */
export function BlurFade({ children, className, delay = 0, duration = 0.5, offset = 8 }: { children: ReactNode; className?: string; delay?: number; duration?: number; offset?: number }) {
  // One tree on server and client; reduced motion only zeroes the timing.
  const reduce = useReducedMotion();
  return (
    <motion.div
      className={className}
      initial={{ opacity: 0, y: offset, filter: "blur(6px)" }}
      animate={{ opacity: 1, y: 0, filter: "blur(0px)" }}
      transition={reduce ? { duration: 0 } : { delay: 0.04 + delay, duration, ease: "easeOut" }}
    >
      {children}
    </motion.div>
  );
}
