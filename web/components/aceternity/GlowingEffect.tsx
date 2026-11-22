"use client";

import { memo, useCallback, useEffect, useRef } from "react";
import { animate, useReducedMotion } from "motion/react";

/**
 * A brass arc on the parent's border that turns to face the pointer as it comes near. From
 * Aceternity UI's Glowing Effect (https://ui.aceternity.com/components/glowing-effect, MIT; also
 * listed on 21st.dev), with its four-colour gradient replaced by the brass tokens and `cn` dropped.
 * The parent must be `position: relative` with a border radius to inherit. One listener on the body
 * moves CSS variables only, so React never re-renders on pointer moves. Touch screens never see it.
 */
export const GlowingEffect = memo(function GlowingEffect({
  spread = 40,
  proximity = 64,
  inactiveZone = 0.01,
  borderWidth = 2,
  movementDuration = 2,
}: {
  spread?: number;
  proximity?: number;
  inactiveZone?: number;
  borderWidth?: number;
  movementDuration?: number;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const last = useRef({ x: 0, y: 0 });
  const frame = useRef(0);
  const reduce = useReducedMotion();

  const onMove = useCallback(
    (e?: { x: number; y: number }) => {
      if (!ref.current) return;
      cancelAnimationFrame(frame.current);
      frame.current = requestAnimationFrame(() => {
        const el = ref.current;
        if (!el) return;
        const { left, top, width, height } = el.getBoundingClientRect();
        const x = e?.x ?? last.current.x;
        const y = e?.y ?? last.current.y;
        if (e) last.current = { x, y };
        const cx = left + width / 2;
        const cy = top + height / 2;
        if (Math.hypot(x - cx, y - cy) < 0.5 * Math.min(width, height) * inactiveZone) {
          el.style.setProperty("--active", "0");
          return;
        }
        const near = x > left - proximity && x < left + width + proximity && y > top - proximity && y < top + height + proximity;
        el.style.setProperty("--active", near ? "1" : "0");
        if (!near) return;
        const from = parseFloat(el.style.getPropertyValue("--start")) || 0;
        const target = (180 * Math.atan2(y - cy, x - cx)) / Math.PI + 90;
        const to = from + (((target - from + 180) % 360) - 180);
        if (reduce) {
          el.style.setProperty("--start", String(to));
          return;
        }
        animate(from, to, { duration: movementDuration, ease: [0.16, 1, 0.3, 1], onUpdate: (v) => el.style.setProperty("--start", String(v)) });
      });
    },
    [inactiveZone, proximity, movementDuration, reduce],
  );

  useEffect(() => {
    const onScroll = () => onMove();
    const onPointer = (e: PointerEvent) => onMove(e);
    window.addEventListener("scroll", onScroll, { passive: true });
    document.body.addEventListener("pointermove", onPointer, { passive: true });
    return () => {
      cancelAnimationFrame(frame.current);
      window.removeEventListener("scroll", onScroll);
      document.body.removeEventListener("pointermove", onPointer);
    };
  }, [onMove]);

  return (
    <div
      ref={ref}
      aria-hidden
      className="pointer-events-none absolute inset-0 rounded-[inherit]"
      style={
        {
          "--spread": spread,
          "--start": "0",
          "--active": "0",
          "--glow-bw": `${borderWidth}px`,
          "--gradient": "repeating-conic-gradient(from 236.84deg at 50% 50%, #DDB56A 0%, #B0863A 10%, #CDA355 15%, #DDB56A 20%)",
        } as React.CSSProperties
      }
    >
      <div
        className={[
          "rounded-[inherit]",
          'after:absolute after:inset-[calc(-1*var(--glow-bw))] after:rounded-[inherit] after:content-[""]',
          "after:[border:var(--glow-bw)_solid_transparent]",
          "after:[background:var(--gradient)] after:[background-attachment:fixed]",
          "after:opacity-[var(--active)] after:transition-opacity after:duration-300",
          "after:[mask-clip:padding-box,border-box] after:[mask-composite:intersect]",
          "after:[mask-image:linear-gradient(#0000,#0000),conic-gradient(from_calc((var(--start)-var(--spread))*1deg),#00000000_0deg,#fff,#00000000_calc(var(--spread)*2deg))]",
        ].join(" ")}
      />
    </div>
  );
});
