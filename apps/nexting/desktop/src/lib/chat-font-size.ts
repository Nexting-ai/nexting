export const CHAT_FONT_SIZE_KEY = "pinclaw_chat_font_size";

export type ChatFontSizePreset = "compact" | "standard" | "comfortable" | "large";
export type ChatFontSizePreference = "auto" | ChatFontSizePreset;
export type EffectiveChatFontSizePx = 13 | 14 | 15 | 16;

export type DisplayMetrics = {
  width: number;
  height: number;
  devicePixelRatio: number;
};

export const CHAT_FONT_SIZE_PRESETS: readonly ChatFontSizePreset[] = [
  "compact",
  "standard",
  "comfortable",
  "large",
] as const;

export const CHAT_FONT_SIZE_PX: Readonly<Record<ChatFontSizePreset, EffectiveChatFontSizePx>> = {
  compact: 13,
  standard: 14,
  comfortable: 15,
  large: 16,
};

export function parseChatFontSizePreference(
  raw: string | null | undefined,
): ChatFontSizePreference {
  if (
    raw === "auto" ||
    raw === "compact" ||
    raw === "standard" ||
    raw === "comfortable" ||
    raw === "large"
  ) {
    return raw;
  }
  return "auto";
}

export function readDisplayMetrics(): DisplayMetrics | null {
  if (typeof window === "undefined") return null;
  const screen = window.screen;
  const width =
    typeof screen?.width === "number" && Number.isFinite(screen.width) && screen.width > 0
      ? screen.width
      : 0;
  const height =
    typeof screen?.height === "number" && Number.isFinite(screen.height) && screen.height > 0
      ? screen.height
      : 0;
  const dpr =
    typeof window.devicePixelRatio === "number" &&
    Number.isFinite(window.devicePixelRatio) &&
    window.devicePixelRatio > 0
      ? window.devicePixelRatio
      : 1;
  if (!width || !height) return null;
  return { width, height, devicePixelRatio: dpr };
}

/**
 * Pick the most comfortable default chat font preset for the user's current screen geometry and scale:
 * - Unscaled 4K/5K desktop monitors (3840x2160+ at 1x) have very small physical CSS pixels -> comfortable (15px).
 * - External large monitors (non-Retina >=1920px wide, or HiDPI 27"+ monitors at 2304px+ / 1920x1080@2x)
 *   have lower effective logical PPI than a 13"-16" Retina laptop -> compact (13px) avoids oversized text.
 * - MacBook Air / MacBook Pro Retina and standard laptop displays -> standard (14px).
 */
export function recommendChatFontSizePreset(
  metrics: DisplayMetrics | null | undefined,
): ChatFontSizePreset {
  if (!metrics || metrics.width <= 0 || metrics.height <= 0) return "standard";
  const width = Math.max(metrics.width, metrics.height);
  const height = Math.min(metrics.width, metrics.height);
  const dpr =
    Number.isFinite(metrics.devicePixelRatio) && metrics.devicePixelRatio > 0
      ? metrics.devicePixelRatio
      : 1;

  // Unscaled 4K+ desktop panels render CSS px physically tiny.
  if (width >= 3840 && height >= 2000 && dpr <= 1.1) {
    return "comfortable";
  }

  // Non-Retina / standard-DPI large external monitors (e.g. 24"-27" 1080p/2K/ultrawide, Windows 100%-150%).
  if (dpr < 1.75 && width >= 1920) {
    return "compact";
  }

  // HiDPI / Retina large external monitors (e.g. 27" 5K/4K at 2560x1440@2x, 2304x1296@2x, or 4K scaled to 1920x1080@2x).
  // Preserves standard (14px) on MacBook Pro 16" Retina (1728x1117 default and 2056x1329 More Space).
  if (dpr >= 1.75 && (width >= 2304 || (width === 1920 && height === 1080))) {
    return "compact";
  }

  return "standard";
}

export function resolveChatFontSize(
  preference: ChatFontSizePreference,
  metrics: DisplayMetrics | null = readDisplayMetrics(),
): {
  preset: ChatFontSizePreset;
  px: EffectiveChatFontSizePx;
  copilotPx: number;
  tuiPx: number;
  tuiLineHeightPx: number;
  isAuto: boolean;
} {
  const preset = preference === "auto" ? recommendChatFontSizePreset(metrics) : preference;
  const px = CHAT_FONT_SIZE_PX[preset];
  const tuiPx = Math.max(12, px - 1);
  // Preserve exact 17px line-height at standard 13px TUI size (matching live PTY rows and visual tests).
  const tuiLineHeightPx = tuiPx === 13 ? 17 : Math.round((tuiPx * 17) / 13);
  return {
    preset,
    px,
    copilotPx: Math.max(12.5, px - 0.5),
    tuiPx,
    tuiLineHeightPx,
    isAuto: preference === "auto",
  };
}

export function stepChatFontSizePreset(
  preference: ChatFontSizePreference,
  delta: 1 | -1,
  metrics: DisplayMetrics | null = readDisplayMetrics(),
): ChatFontSizePreset {
  const current = resolveChatFontSize(preference, metrics).preset;
  const index = CHAT_FONT_SIZE_PRESETS.indexOf(current);
  const nextIndex = Math.max(0, Math.min(CHAT_FONT_SIZE_PRESETS.length - 1, index + delta));
  return CHAT_FONT_SIZE_PRESETS[nextIndex];
}
