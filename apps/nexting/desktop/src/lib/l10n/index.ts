import { useDesktopPreferences } from "../preferences";
import { nativePlatform } from "../native-platform";
import type { SupportedLocale } from "../../../../../../shared/i18n/locale";
import { desktopI18n, type DesktopKey, type DesktopMessageArguments } from "../../../electron/shared/desktop-i18n";

// Accept historical inputs at renderer entry points. New reads use the effective locale.
export type Language = SupportedLocale | "zh-CN";

export function t<Key extends DesktopKey<"text">>(key: Key, language: string, ...args: DesktopMessageArguments<`text.${Key}`>): string {
  return desktopI18n(language, nativePlatform()).t(`text.${key}`, ...args);
}

export function useLanguage(): SupportedLocale {
  return useDesktopPreferences().preferences.effectiveLocale;
}
