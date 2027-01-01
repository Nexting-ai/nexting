import type { CSSProperties } from "react";
import { useDesktopTheme } from "../../lib/preferences";

const GRID_CELLS = Array.from({ length: 9 }, (_, index) => index);
// 4x4 "N" pixel coordinates [col, row] ordered along the continuous N stroke:
// left bar (bottom -> top), diagonal (top-left -> bottom-right), right bar (bottom -> top).
const N_CELLS: ReadonlyArray<readonly [number, number]> = [
  [1, 4], [1, 3], [1, 2], [1, 1],
  [2, 2], [3, 3],
  [4, 4], [4, 3], [4, 2], [4, 1],
];

/** Decorative activity indicator owned by theme presets with `matrixLoader`. The caller owns the status text. */
export default function MatrixLoader({
  variant,
  shape,
}: {
  variant: "run" | "think" | "wait";
  shape?: "n";
}) {
  const { features } = useDesktopTheme();
  if (!features.matrixLoader) return null;

  if (shape === "n") {
    return (
      <span className="matrix-loader" data-variant={variant} data-shape="n" aria-hidden="true">
        {N_CELLS.map(([col, row], step) => (
          <span
            key={`${col}-${row}`}
            style={{ gridColumn: col, gridRow: row, "--matrix-step": step } as CSSProperties}
          />
        ))}
      </span>
    );
  }

  return (
    <span className="matrix-loader" data-variant={variant} aria-hidden="true">
      {GRID_CELLS.map(cell => <span key={cell} />)}
    </span>
  );
}
