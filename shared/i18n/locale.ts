import config from "./config.json" with { type: "json" };

export const LOCALE_ENDONYMS = Object.freeze(config.endonyms);
export type SupportedLocale = keyof typeof LOCALE_ENDONYMS;
export type LocalePreference = "system" | SupportedLocale;

export function isSupportedLocale(value: unknown): value is SupportedLocale {
  return typeof value === "string" && Object.hasOwn(LOCALE_ENDONYMS, value);
}

export const SUPPORTED_LOCALES: readonly SupportedLocale[] = Object.freeze(config.supportedLocales.filter(isSupportedLocale));
export const DEFAULT_LOCALE = isSupportedLocale(config.defaultLocale) ? config.defaultLocale : "en";
const fallbackChains: Readonly<Record<string, readonly string[]>> = config.fallbackChains;

function canonicalTag(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.length > 255) return undefined;
  try {
    return Intl.getCanonicalLocales(raw.trim().replaceAll("_", "-"))[0];
  } catch {
    return undefined;
  }
}

/** Prefer an exact locale, then try the most specific configured alias or parent tag. */
export function normalizeLocale(raw: unknown): SupportedLocale | undefined {
  let tag = canonicalTag(raw);
  while (tag) {
    if (isSupportedLocale(tag)) return tag;
    const fallback = Object.hasOwn(fallbackChains, tag) ? fallbackChains[tag]?.find(isSupportedLocale) : undefined;
    if (fallback) return fallback;
    const separator = tag.lastIndexOf("-");
    tag = separator === -1 ? undefined : tag.slice(0, separator);
  }
  return undefined;
}

export function parseLocalePreference(raw: unknown): LocalePreference {
  return normalizeLocale(raw) ?? "system";
}

export function resolveLocale(preference: LocalePreference, systemLocales: readonly string[]): SupportedLocale {
  if (preference !== "system") return preference;
  for (const raw of systemLocales) {
    const locale = normalizeLocale(raw);
    if (locale) return locale;
  }
  return DEFAULT_LOCALE;
}

// Keep the Chinese tag understood by earlier versions of the embedded site.
const CLOUD_WIRE_LOCALES = SUPPORTED_LOCALES.map(locale => locale === "zh-Hans" ? "zh-CN" : locale);

export function cloudWireLocale(locale: unknown, supportedOnCloud: readonly string[] = CLOUD_WIRE_LOCALES): string {
  const requested = canonicalTag(locale);
  const normalized = normalizeLocale(requested);
  const supported = supportedOnCloud.map(canonicalTag).filter((tag): tag is string => tag !== undefined);
  return supported.find(tag => tag === requested)
    ?? (normalized && supported.find(tag => normalizeLocale(tag) === normalized))
    ?? "en";
}
