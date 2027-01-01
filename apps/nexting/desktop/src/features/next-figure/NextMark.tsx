import type { SVGProps } from "react";
import { NEXT_ORANGE, NEXT_PATHS } from "../../../electron/shared/next-mark";

// The orange outline belongs to Next. Each Personal Agent keeps
// its own ring across renames, restarts and light/dark appearance changes.
const family = [
  ["#304CCC", "#567BF7", "round"],
  ["#649029", "#A5D046", "slant"],
  ["#DA4786", "#FA8AC2", "arch"],
  ["#048681", "#3BCABB", "round"],
  ["#8B44C9", "#C284F5", "slant"],
  ["#0689C8", "#48BFF5", "arch"],
  ["#B5820C", "#EFBD24", "round"],
  ["#625C58", "#B3ADA8", "slant"],
] as const;
const next = [NEXT_ORANGE, NEXT_ORANGE, "vertical"] as const;

function appearance(identity?: string) {
  if (!identity) return next;
  const chosen = /^mark:([0-7]):([0-5])$/.exec(identity);
  if (chosen) {
    const [light, dark] = family[Number(chosen[1])];
    const shapes = ["vertical", "round", "slant", "arch", "star", "wink"] as const;
    return [light, dark, shapes[Number(chosen[2])]] as const;
  }
  let value = 0;
  for (const c of identity) value = (Math.imul(value, 31) + c.charCodeAt(0)) >>> 0;
  return family[value % family.length];
}

type Props = SVGProps<SVGSVGElement> & {
  identity?: string;
  size?: number;
  mood?: "idle" | "listen" | "think" | "work" | "done" | "sleep";
};

/** Shared outline for the Next identity and the sidebar's color-coded workspaces. */
export function NextGlyph({
  size, strokeWidth = 1.9, stroke = "currentColor", ...props
}: SVGProps<SVGSVGElement> & { size: number }) {
  return (
    <svg
      {...props}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke={stroke}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {NEXT_PATHS.map((d) => <path key={d} stroke={stroke} d={d} />)}
    </svg>
  );
}

export function NextMark({ identity, size = 18, mood = "idle", className, ...props }: Props) {
  const classes = ["next-mark", className].filter(Boolean).join(" ");
  if (!identity) {
    return <NextGlyph {...props} className={classes} size={size} stroke={NEXT_ORANGE} />;
  }
  const [light, dark, shape] = appearance(identity);
  const small = size <= 32;
  const weight = small ? 12 : 9.5;
  const eye = (x: number) => {
    const scale = mood === "listen" ? 1.35 : mood === "think" ? 0.85 : 1;
    if (shape === "star") {
      return <path transform={`translate(${x},52)`} d="M0-14Q2-2 11 0Q2 2 0 14Q-2 2-11 0Q-2-2 0-14" />;
    }
    if (shape === "wink" && x > 50) return <path d="M57 46l13 7-13 8" fill="none" stroke="currentColor" strokeWidth={8} />;
    if (shape === "round") {
      const r = small ? 9 : 8;
      return <ellipse cx={x} cy={53} rx={r} ry={r * scale} />;
    }
    if (shape === "slant") {
      const dy = (small ? 10 : 8.5) * scale;
      const dx = small ? 5.5 : 5;
      return (
        <path
          d={`M${x - dx} ${53 + dy}L${x + dx} ${53 - dy}`}
          stroke="currentColor"
          strokeWidth={small ? 11 : 9}
        />
      );
    }
    if (shape === "arch") {
      const r = small ? 10.5 : 9.5;
      const h = (small ? 17 : 15.5) * scale;
      return (
        <path
          d={`M${x - r} ${53 + h / 2}v${r - h}a${r} ${r} 0 0 1 ${2 * r} 0v${h - r}Z`}
          stroke="currentColor"
          strokeWidth={2}
        />
      );
    }
    const h = (small ? 27 : 23) * scale;
    return <rect x={x - weight / 2} y={53 - h / 2} width={weight} height={h} rx={weight / 2} />;
  };
  const expression = {
    work: small ? "M34 66V40L63 66V40" : "M35 66V40L62 66V40",
    done: small ? "M26 57Q34 43 42 57M55 57Q63 43 71 57" : "M27 57Q35 43 43 57M54 57Q62 43 70 57",
    sleep: small ? "M27 57H41M56 57H70" : "M28 57H42M55 57H69",
  };
  return (
    <svg
      {...props}
      className={classes}
      width={size}
      height={size}
      viewBox="0 0 100 100"
      aria-hidden="true"
      focusable="false"
      data-mood={mood}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path
        d={
          small
            ? "M50 11.5H80A11.75 11.75 0 0 1 88.5 23.25V50A38.5 38.5 0 1 1 50 11.5Z"
            : "M50 10.5H80A12.25 12.25 0 0 1 89.5 22.75V50A39.5 39.5 0 1 1 50 10.5Z"
        }
        fill="none"
        stroke={`light-dark(${light}, ${dark})`}
        strokeWidth={small ? 13 : 11}
      />
      <g color="light-dark(#23150F, #F5EBD8)" fill="currentColor" stroke="none">
        {mood === "work" || mood === "done" || mood === "sleep" ? (
          <path
            d={expression[mood]}
            fill="none"
            stroke="currentColor"
            strokeWidth={weight * (mood === "work" ? 1 : mood === "done" ? 0.8 : 0.75)}
          />
        ) : (
          <g transform={mood === "think" ? "translate(5 -9)" : undefined}>
            {eye(small ? 34 : 35)}
            {eye(small ? 64 : 63)}
          </g>
        )}
      </g>
    </svg>
  );
}
