// Shared feed turn-rail geometry, layout, and viewport-visibility policy.
// Preserves NextingAgentPaperTurnRailPolicy exports while supporting the
// compact vertically centered tick stack and live in-viewport active states.

export const RAIL_GUTTER = 22;
/** 19 pt from the paper's leading edge, independent of window and text width. */
export const RAIL_LEADING = 19;
export const TICK_HEIGHT = 2;
export const TICK_GAP = 6;
export const TICK_STEP = TICK_HEIGHT + TICK_GAP;
export const TRACK_PAD_Y = 8;

export interface TurnSpan {
  id: string;
  top: number;
  bottom: number;
}

export interface TurnTickLayout {
  trackHeight: number;
  tops: number[];
}

export function railVisible(userTurns: number, overflow: boolean): boolean {
  return userTurns >= 2 && overflow;
}

export function tickTop(
  offsetTop: number,
  contentHeight: number,
  trackHeight: number,
): number {
  return contentHeight > 0 ? (offsetTop / contentHeight) * trackHeight : 0;
}

/**
 * Lays out `count` horizontal ticks evenly spaced at `TICK_STEP` (8px) inside a
 * compact track, compressing proportionally when the stack would exceed
 * `availableHeight`.
 */
export function layoutTurnTicks(
  count: number,
  availableHeight: number,
): TurnTickLayout {
  if (count <= 0) return { trackHeight: 0, tops: [] };
  const bound =
    Number.isFinite(availableHeight) && availableHeight > 0
      ? availableHeight
      : 0;
  if (count === 1) {
    const pad =
      bound > 0
        ? Math.max(0, Math.min(TRACK_PAD_Y, Math.floor((bound - TICK_HEIGHT) / 2)))
        : TRACK_PAD_Y;
    const trackHeight =
      bound > 0
        ? Math.min(bound, TICK_HEIGHT + pad * 2)
        : TICK_HEIGHT + TRACK_PAD_Y * 2;
    return { trackHeight, tops: [pad] };
  }
  const preferredSpan = (count - 1) * TICK_STEP;
  if (bound <= 0) {
    const tops = Array.from(
      { length: count },
      (_, index) => TRACK_PAD_Y + index * TICK_STEP,
    );
    return {
      trackHeight: preferredSpan + TICK_HEIGHT + TRACK_PAD_Y * 2,
      tops,
    };
  }
  const pad = Math.max(0, Math.min(TRACK_PAD_Y, (bound - TICK_HEIGHT) / 2));
  const maxSpan = Math.max(0, bound - TICK_HEIGHT - pad * 2);
  const span = Math.min(preferredSpan, maxSpan);
  const step = span / (count - 1);
  const trackHeight = Math.min(bound, Math.round(span + TICK_HEIGHT + pad * 2));
  const tops = Array.from({ length: count }, (_, index) => pad + index * step);
  return { trackHeight, tops };
}

export function nearestTurn(
  y: number,
  ticks: ReadonlyArray<{ id: string; top: number }>,
): string | null {
  let best: { id: string; distance: number } | null = null;
  for (const tick of ticks) {
    const distance = Math.abs(tick.top - y);
    if (!best || distance < best.distance) best = { id: tick.id, distance };
  }
  return best?.id ?? null;
}

/**
 * Returns the IDs of all turns whose document span intersects the readable
 * viewport `[viewTop, viewBottom]`. Always highlights at least the closest turn
 * when `spans` is non-empty so the indicator never goes completely dark.
 */
export function visibleTurnIds(
  spans: ReadonlyArray<TurnSpan>,
  viewTop: number,
  viewBottom: number,
): Set<string> {
  const active = new Set<string>();
  if (!spans.length) return active;
  const top = Math.min(viewTop, viewBottom);
  const bottom = Math.max(viewTop, viewBottom);
  const height = Math.max(1, bottom - top);
  const inset = Math.min(8, height * 0.04);
  for (const span of spans) {
    if (span.bottom > top + inset && span.top < bottom - inset) {
      active.add(span.id);
    }
  }
  if (active.size > 0) return active;
  const mid = (top + bottom) / 2;
  let closest: { id: string; distance: number } | null = null;
  for (const span of spans) {
    const distance =
      mid < span.top ? span.top - mid : mid > span.bottom ? mid - span.bottom : 0;
    if (!closest || distance < closest.distance) {
      closest = { id: span.id, distance };
    }
  }
  if (closest) active.add(closest.id);
  return active;
}

export function setsEqual(
  a: ReadonlySet<string>,
  b: ReadonlySet<string>,
): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) if (!b.has(item)) return false;
  return true;
}

export function escapeCssId(id: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(id);
  }
  return id.replace(/([^\w-])/g, "\\$1");
}

export function previewText(raw: string): string {
  return (
    raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) ?? ""
  );
}
