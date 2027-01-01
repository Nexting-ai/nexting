import { createContext, useContext, useEffect, useState } from "react";
import { type AppearancePreference, type EffectiveAppearance } from "../../electron/shared/app-appearance";
import {
  defaultThemePresetForPlatform,
  getThemeDefinition,
  isRegisteredThemePreset,
  lockedThemePolarity,
  resolveThemeAttribute,
  resolveThemePolarity,
  type ThemeDefinition,
} from "../../electron/shared/theme-registry";
import type { NextingBridge } from "../../electron/shared/ipc-contract";
import {
  parseLocalePreference,
  resolveLocale,
  type LocalePreference,
} from "../../../../../shared/i18n/locale";
import {
  CHAT_FONT_SIZE_KEY,
  parseChatFontSizePreference,
  readDisplayMetrics,
  resolveChatFontSize,
  type ChatFontSizePreference,
  type DisplayMetrics,
} from "./chat-font-size";
import { nativePlatform } from "./native-platform";

export { CHAT_FONT_SIZE_KEY };
export const THEME_KEY = "pinclaw_theme";
export const THEME_PRESET_KEY = "pinclaw_theme_preset";
const LEGACY_UI_STYLE_KEY = "pinclaw_ui_style";
const LANGUAGE_KEY = "pinclaw_language";
export type DesktopPreferenceChange =
  | {
      theme: AppearancePreference;
      themePreset?: never;
      languagePreference?: never;
      chatFontSize?: never;
    }
  | { themePreset: string; theme?: never; languagePreference?: never; chatFontSize?: never }
  | {
      languagePreference: LocalePreference;
      theme?: never;
      themePreset?: never;
      chatFontSize?: never;
    }
  | {
      chatFontSize: ChatFontSizePreference;
      theme?: never;
      themePreset?: never;
      languagePreference?: never;
    };

function nativeBridge():
  | (Pick<NextingBridge, "systemLocales" | "osSystemDark"> & Partial<Pick<NextingBridge, "listen">>)
  | undefined {
  if (typeof window === "undefined") return undefined;
  return (
    window as Window & {
      nexting?: Pick<NextingBridge, "systemLocales" | "osSystemDark"> &
        Partial<Pick<NextingBridge, "listen">>;
    }
  ).nexting;
}

const nativeOsDarkListeners = new Set<(dark: boolean) => void>();
let nativeOsDarkState: { bridge: object; dark: boolean } | null = null;
let nativeOsDarkSubscribedBridge: object | null = null;
let nativeOsDarkUnsubscribe: (() => void) | null = null;

function ensureNativeOsDarkSubscription(
  bridge: Pick<NextingBridge, "osSystemDark"> & Partial<Pick<NextingBridge, "listen">>,
): boolean | null {
  if (typeof bridge.osSystemDark !== "boolean") return null;
  if (!nativeOsDarkState || nativeOsDarkState.bridge !== bridge) {
    nativeOsDarkState = { bridge, dark: bridge.osSystemDark };
  }
  if (nativeOsDarkSubscribedBridge !== bridge && typeof bridge.listen === "function") {
    nativeOsDarkUnsubscribe?.();
    nativeOsDarkUnsubscribe = null;
    nativeOsDarkSubscribedBridge = bridge;
    nativeOsDarkUnsubscribe = bridge.listen("system-theme-changed", (payload) => {
      if (nativeOsDarkSubscribedBridge !== bridge) return;
      const dark =
        typeof payload === "object" && payload !== null
          ? (payload as { dark?: unknown }).dark
          : undefined;
      if (typeof dark !== "boolean") return;
      nativeOsDarkState = { bridge, dark };
      for (const listener of nativeOsDarkListeners) listener(dark);
    });
  }
  return nativeOsDarkState.dark;
}

function readSystemDark(): boolean {
  const bridge = nativeBridge();
  if (bridge) {
    const osDark = ensureNativeOsDarkSubscription(bridge);
    if (osDark !== null) return osDark;
  }
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches
  );
}

export function readDesktopLocale(preference = readLanguagePreference()) {
  const native = nativeBridge()?.systemLocales;
  const browser =
    typeof navigator !== "undefined"
      ? navigator.languages?.length
        ? navigator.languages
        : [navigator.language]
      : [];
  return resolveLocale(preference, native?.length ? native : browser);
}

function readLanguagePreference(): LocalePreference {
  try {
    return parseLocalePreference(localStorage.getItem(LANGUAGE_KEY));
  } catch {
    return "system";
  }
}

function readThemePreset(): string {
  const platform = nativePlatform();
  const fallback = defaultThemePresetForPlatform(platform);
  try {
    const saved = localStorage.getItem(THEME_PRESET_KEY);
    if (isRegisteredThemePreset(saved)) return saved;
    if (platform === "darwin" && localStorage.getItem(LEGACY_UI_STYLE_KEY) === "clean")
      return "minimal";
  } catch {
    /* A restricted renderer still falls back to its platform default preset. */
  }
  return fallback;
}

function readChatFontSizePreference(): ChatFontSizePreference {
  try {
    return parseChatFontSizePreference(localStorage.getItem(CHAT_FONT_SIZE_KEY));
  } catch {
    return "auto";
  }
}

export function readDesktopPreferences() {
  let theme: AppearancePreference = "system";
  try {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved === "dark" || saved === "light") theme = saved;
  } catch {
    /* A restricted renderer still follows the system. */
  }
  const themePreset = readThemePreset();
  const languagePreference = readLanguagePreference();
  const effectiveLocale = readDesktopLocale(languagePreference);
  const chatFontSize = readChatFontSizePreference();
  return { theme, themePreset, languagePreference, effectiveLocale, chatFontSize };
}

export function applyDesktopPreferences(
  preferences: ReturnType<typeof readDesktopPreferences>,
  systemDark = readSystemDark(),
  displayMetrics: DisplayMetrics | null = readDisplayMetrics(),
) {
  if (typeof document === "undefined" || !document.documentElement?.dataset) return;
  const definition = getThemeDefinition(preferences.themePreset, nativePlatform());
  const dataset = document.documentElement.dataset;
  dataset.theme = resolveThemeAttribute(definition, preferences.theme);
  dataset.themePreset = definition.id;
  dataset.uiMaterial = definition.material;
  dataset.effectiveTheme = resolveThemePolarity(definition, preferences.theme, systemDark);
  const resolvedFont = resolveChatFontSize(preferences.chatFontSize, displayMetrics);
  dataset.chatFontSize = String(resolvedFont.px);
  const rootStyle = (document.documentElement as { style?: CSSStyleDeclaration }).style;
  if (rootStyle && typeof rootStyle.setProperty === "function") {
    rootStyle.setProperty("--nexting-chat-font-size", `${resolvedFont.px}px`);
    rootStyle.setProperty("--nexting-copilot-font-size", `${resolvedFont.copilotPx}px`);
    rootStyle.setProperty("--nexting-tui-font-size", `${resolvedFont.tuiPx}px`);
    rootStyle.setProperty("--nexting-tui-line-height", `${resolvedFont.tuiLineHeightPx}px`);
  }
  document.documentElement.lang = preferences.effectiveLocale;
}

export function useSystemDark(): boolean {
  const [systemDark, setSystemDark] = useState(readSystemDark);
  useEffect(() => {
    const bridge = nativeBridge();
    if (bridge) {
      const initial = ensureNativeOsDarkSubscription(bridge);
      if (initial !== null) {
        setSystemDark(initial);
        const onNativeChange = (dark: boolean) => setSystemDark(dark);
        nativeOsDarkListeners.add(onNativeChange);
        return () => {
          nativeOsDarkListeners.delete(onNativeChange);
        };
      }
    }
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const query = window.matchMedia("(prefers-color-scheme: dark)");
    const changed = () => setSystemDark(query.matches);
    changed();
    query.addEventListener("change", changed);
    return () => query.removeEventListener("change", changed);
  }, []);
  return systemDark;
}

function displayMetricsKey(metrics: DisplayMetrics | null): string {
  return metrics ? `${metrics.width}x${metrics.height}@${metrics.devicePixelRatio}` : "none";
}

export function useDisplayMetrics(): DisplayMetrics | null {
  const [metrics, setMetrics] = useState<DisplayMetrics | null>(readDisplayMetrics);
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
    const sync = () => {
      const next = readDisplayMetrics();
      setMetrics((current) =>
        displayMetricsKey(current) === displayMetricsKey(next) ? current : next,
      );
    };
    window.addEventListener("resize", sync);
    window.addEventListener("focus", sync);
    const doc = typeof document !== "undefined" ? document : undefined;
    doc?.addEventListener?.("visibilitychange", sync);
    const screenTarget = window.screen as (Screen & EventTarget) | undefined;
    screenTarget?.addEventListener?.("change", sync);
    let mediaQuery: MediaQueryList | null = null;
    if (typeof window.matchMedia === "function" && typeof window.devicePixelRatio === "number") {
      mediaQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
      mediaQuery.addEventListener?.("change", sync);
    }
    // Moving a same-size window across same-DPR monitors (e.g. 1512x982@2x -> 2560x1440@2x)
    // may not fire resize or resolution media queries; poll lightly while visible.
    const poll =
      typeof window.setInterval === "function"
        ? window.setInterval(() => {
            if (!doc || doc.visibilityState !== "hidden") sync();
          }, 2500)
        : null;
    return () => {
      window.removeEventListener("resize", sync);
      window.removeEventListener("focus", sync);
      doc?.removeEventListener?.("visibilitychange", sync);
      screenTarget?.removeEventListener?.("change", sync);
      mediaQuery?.removeEventListener?.("change", sync);
      if (poll !== null && typeof window.clearInterval === "function") window.clearInterval(poll);
    };
  }, [metrics?.devicePixelRatio]);
  return metrics;
}

export function useDesktopPreferences(syncDom?: boolean) {
  const shared = useOptionalSharedDesktopTheme();
  const shouldSyncDom = syncDom ?? !shared;
  const [preferences, setPreferences] = useState(readDesktopPreferences);
  const systemDark = useSystemDark();
  const displayMetrics = useDisplayMetrics();
  useEffect(() => {
    if (shouldSyncDom) applyDesktopPreferences(preferences, systemDark, displayMetrics);
  }, [shouldSyncDom, preferences, systemDark, displayMetrics]);
  useEffect(() => {
    // New: test renderers stub a partial `window`; the listeners are optional there.
    if (shared || typeof window === "undefined" || typeof window.addEventListener !== "function")
      return;
    const update = () => setPreferences(readDesktopPreferences());
    window.addEventListener("nexting-preferences", update);
    window.addEventListener("storage", update);
    window.addEventListener("languagechange", update);
    return () => {
      window.removeEventListener("nexting-preferences", update);
      window.removeEventListener("storage", update);
      window.removeEventListener("languagechange", update);
    };
  }, [shared]);
  function update(change: DesktopPreferenceChange) {
    if (change.theme !== undefined) localStorage.setItem(THEME_KEY, change.theme);
    else if (change.themePreset !== undefined) {
      const normalized = getThemeDefinition(change.themePreset, nativePlatform()).id;
      localStorage.setItem(THEME_PRESET_KEY, normalized);
    } else if (change.chatFontSize !== undefined) {
      localStorage.setItem(CHAT_FONT_SIZE_KEY, parseChatFontSizePreference(change.chatFontSize));
    } else localStorage.setItem(LANGUAGE_KEY, change.languagePreference);
    const next = readDesktopPreferences();
    setPreferences(next);
    applyDesktopPreferences(next, systemDark, displayMetrics);
    window.dispatchEvent(new Event("nexting-preferences"));
  }
  if (shared) return { preferences: shared.preferences, update: shared.update };
  return { preferences, update };
}

export type ResolvedDesktopTheme = {
  preferences: ReturnType<typeof readDesktopPreferences>;
  definition: ThemeDefinition;
  effectiveAppearance: EffectiveAppearance;
  polarityLocked: EffectiveAppearance | null;
  chrome: ThemeDefinition["chrome"][EffectiveAppearance];
  features: ThemeDefinition["features"];
  update: (change: DesktopPreferenceChange) => void;
};

export const DesktopThemeContext = createContext<ResolvedDesktopTheme | null>(null);

export function useOptionalSharedDesktopTheme(): ResolvedDesktopTheme | null {
  return useContext(DesktopThemeContext);
}

export function useDesktopTheme(): ResolvedDesktopTheme {
  const shared = useOptionalSharedDesktopTheme();
  const { preferences, update } = useDesktopPreferences(!shared);
  const systemDark = useSystemDark();
  const displayMetrics = useDisplayMetrics();
  const definition = getThemeDefinition(preferences.themePreset, nativePlatform());
  const polarityLocked = lockedThemePolarity(definition);
  const resolvedAppearance = resolveThemePolarity(definition, preferences.theme, systemDark);
  const chrome = definition.chrome[resolvedAppearance];

  useEffect(() => {
    if (!shared) applyDesktopPreferences(preferences, systemDark, displayMetrics);
  }, [shared, preferences, systemDark, displayMetrics]);

  if (shared) return shared;

  return {
    preferences,
    definition,
    effectiveAppearance: resolvedAppearance,
    polarityLocked,
    chrome,
    features: definition.features,
    update,
  };
}

export function isMacCleanPreset(themePreset: string): boolean {
  return nativePlatform() === "darwin" && themePreset === "minimal";
}

export function useIsMacCleanStyle(): boolean {
  const shared = useOptionalSharedDesktopTheme();
  const { preferences } = useDesktopPreferences(!shared);
  return isMacCleanPreset((shared?.preferences ?? preferences).themePreset);
}
