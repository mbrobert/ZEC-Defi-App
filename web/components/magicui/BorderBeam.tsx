"use client";

import { motion, useReducedMotion, type MotionStyle } from "motion/react";

/**
 * A short light that travels round its parent's border. From Magic UI's Border Beam
 * (https://magicui.design/docs/components/border-beam, MIT), rewritten for Tailwind 3: the v4-only
 * mask and gradient utilities are inline styles here. Colours default to the brass pair. The parent
 * must be `position: relative`. With reduced motion asked for, nothing is drawn.
 */
export function BorderBeam({
  size = 120,
  duration = 9,
  delay = 0,
  colorFrom = "#DDB56A",
  colorTo = "#B0863A",
  borderWidth = 1.5,
}: {
  size?: number;
  duration?: number;
  delay?: number;
  colorFrom?: string;
  colorTo?: string;
  borderWidth?: number;
}) {
  // Hidden by CSS rather than unrendered, so the server and client trees always match.
  const reduce = useReducedMotion();
  return (
    // The overflow-hidden shell keeps the travelling square out of the parent's scrollable overflow: a
    // mask hides it visually, but a transformed child still widens the parent's scrollWidth (the e2e
    // overflow check caught it on the wizard's collateral card). The ring sits inside this box.
    <div
      aria-hidden
      className="pointer-events-none absolute inset-0 overflow-hidden rounded-[inherit] motion-reduce:hidden"
    >
      <div
        className="absolute inset-0 rounded-[inherit] border-transparent"
        style={{
          borderWidth,
          borderStyle: "solid",
          // Show only the border ring: the padding box is masked out, the border box kept.
          WebkitMask:
            "linear-gradient(transparent, transparent) padding-box, linear-gradient(#000, #000) border-box",
          mask: "linear-gradient(transparent, transparent) padding-box, linear-gradient(#000, #000) border-box",
          WebkitMaskComposite: "source-in",
          maskComposite: "intersect",
        }}
      >
        <motion.div
          className="absolute aspect-square"
          style={
            {
              width: size,
              offsetPath: `rect(0 auto auto 0 round ${size}px)`,
              background: `linear-gradient(to left, ${colorFrom}, ${colorTo}, transparent)`,
            } as MotionStyle
          }
          initial={{ offsetDistance: "0%" }}
          animate={reduce ? undefined : { offsetDistance: ["0%", "100%"] }}
          transition={{
            repeat: Infinity,
            ease: "linear",
            duration,
            delay: -delay,
          }}
        />
      </div>
    </div>
  );
}
