import {
  DEFAULT_LOCALE,
  isSupportedLocale,
  normalizeLocale,
  type SupportedLocale,
} from "../../../../../shared/i18n/locale";
import { createI18n } from "../../../../../shared/i18n/runtime";

// Only the standalone Playwright fixture defines this build flag.
declare const __NEXTING_VISUAL_I18N__: boolean;
const pseudoFixture =
  typeof __NEXTING_VISUAL_I18N__ !== "undefined" &&
  __NEXTING_VISUAL_I18N__ &&
  typeof window !== "undefined" &&
  new URLSearchParams(window.location.search).get("language") === "en-XA";

export function createDesktopLookup<const Base extends Readonly<Record<string, string>>>(
  catalogs: Readonly<Record<SupportedLocale, Readonly<Record<string, string>>>> & {
    readonly en: Base;
  },
) {
  type Lookup = ReturnType<typeof createI18n<Base>>;
  const localizations = new Map<SupportedLocale, Lookup>();
  const windowsLocalizations = new Map<SupportedLocale, Lookup>();
  return (language: string, platform?: string): Lookup => {
    const locale = isSupportedLocale(language)
      ? language
      : (normalizeLocale(language) ?? DEFAULT_LOCALE);
    const windows = platform === "win32" || platform === "linux";
    const cache = windows ? windowsLocalizations : localizations;
    const existing = cache.get(locale);
    if (existing) return existing;
    const i18n = createI18n<Base>(pseudoFixture && locale === "en" ? "en-XA" : locale, catalogs, {
      allowPseudo: pseudoFixture,
      variant: windows ? "win32" : undefined,
    });
    cache.set(locale, i18n);
    return i18n;
  };
}
