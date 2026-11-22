import { useId } from "react";

/**
 * A field of dots behind a section. From Magic UI's Dot Pattern
 * (https://magicui.design/docs/components/dot-pattern, MIT), in its static form: the original
 * measures its container and draws one animated circle per dot; with no glow wanted, an SVG
 * <pattern> tiles the same dots with no script and no re-render. Colour comes from `currentColor`;
 * fade it at the edges with a mask in `className`/`style`.
 */
export function DotPattern({ gap = 18, radius = 1, className = "", style }: { gap?: number; radius?: number; className?: string; style?: React.CSSProperties }) {
  const id = useId();
  return (
    <svg aria-hidden className={`pointer-events-none absolute inset-0 h-full w-full ${className}`} style={style}>
      <defs>
        <pattern id={id} width={gap} height={gap} patternUnits="userSpaceOnUse">
          <circle cx={radius} cy={radius} r={radius} fill="currentColor" />
        </pattern>
      </defs>
      <rect width="100%" height="100%" fill={`url(#${id})`} />
    </svg>
  );
}
