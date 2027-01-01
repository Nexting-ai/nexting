import { useEffect, type ReactNode } from "react";
import { DesktopThemeContext, useDesktopTheme, useDisplayMetrics } from "../lib/preferences";
import { stepChatFontSizePreset } from "../lib/chat-font-size";
import { invoke, isNative } from "../lib/native";
import { nativePlatform } from "../lib/native-platform";
import { desktopFontSizeShortcut } from "./shell-commands";

/** Keep each renderer on the existing preference channel without owning its content. */
export default function DesktopAppearance({ children, publishLocale = false }: { children: ReactNode; publishLocale?: boolean }) {
  const theme = useDesktopTheme();
  const displayMetrics = useDisplayMetrics();
  const { preferences, definition, effectiveAppearance, polarityLocked, chrome, update } = theme;
  const effectiveLocale = preferences.effectiveLocale;
  const nativeThemePreference = polarityLocked ?? preferences.theme;

  useEffect(() => {
    if (publishLocale && isNative()) void invoke("desktop_set_locale", { locale: effectiveLocale }).catch(() => undefined);
  }, [publishLocale, effectiveLocale]);

  useEffect(() => {
    if (!publishLocale || !isNative()) return;
    void invoke("desktop_set_theme", {
      themePreset: definition.id,
      appearancePreference: nativeThemePreference,
      effectiveAppearance,
      material: definition.material,
      windowBackground: chrome.windowBackground,
      vibrancy: chrome.vibrancy,
    }).catch(() => undefined);
  }, [publishLocale, definition.id, definition.material, nativeThemePreference, effectiveAppearance, chrome.windowBackground, chrome.vibrancy]);

  useEffect(() => {
    if (
      !publishLocale ||
      typeof window === "undefined" ||
      typeof window.addEventListener !== "function"
    )
      return;
    const platform = nativePlatform();
    const onKeyDown = (event: KeyboardEvent) => {
      const action = desktopFontSizeShortcut(event, platform);
      if (!action) return;
      if (
        typeof document !== "undefined" &&
        document.querySelector?.('[aria-modal="true"], dialog[open]')
      )
        return;
      event.preventDefault();
      try {
        if (action === "reset") {
          update({ chatFontSize: "auto" });
        } else {
          update({
            chatFontSize: stepChatFontSizePreset(
              preferences.chatFontSize,
              action === "increase" ? 1 : -1,
              displayMetrics,
            ),
          });
        }
      } catch {
        /* Ignore storage errors during keyboard shortcut invocation. */
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [publishLocale, preferences.chatFontSize, displayMetrics, update]);

  return <DesktopThemeContext.Provider value={theme}>{children}</DesktopThemeContext.Provider>;
}
