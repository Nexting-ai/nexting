import type { SupportedLocale } from "./locale.js";

type Messages = Readonly<Record<string, string>>;
type Catalogs<Base extends Messages> = Readonly<Partial<Record<SupportedLocale, Messages>>> & { readonly en: Base };
type MessageKey<Base extends Messages> = Extract<keyof Base, string>;
type PlaceholderNames<Text extends string> = Text extends `${string}{${infer Name}}${infer Rest}`
  ? Name | PlaceholderNames<Rest>
  : never;
type Values = Readonly<Record<string, string | number>>;
type Arguments<Names extends string> = [Names] extends [never] ? [] : [params: Readonly<Record<Names, string | number>>];
export type MessageArguments<Base extends Messages, Key extends MessageKey<Base>> = Arguments<PlaceholderNames<Base[Key]>>;
type BasePluralKey<Key extends string> = Key extends `${infer Stem}_other` ? Stem : never;
type PluralMessageKeys<Base extends Messages, Stem extends string> = Extract<
  MessageKey<Base>,
  `${Stem}_${Intl.LDMLPluralRule}`
>;
type PluralArguments<Base extends Messages, Stem extends string> = Omit<
  Readonly<Record<PlaceholderNames<Base[PluralMessageKeys<Base, Stem>]>, string | number>>,
  "count"
> & { readonly count: number };

const PLACEHOLDER = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

function cachedFormatter<Options, Formatter>(create: (options?: Options) => Formatter) {
  const formatters = new Map<string, Formatter>();
  return (options?: Options): Formatter => {
    const key = JSON.stringify(options) ?? "";
    const existing = formatters.get(key);
    if (existing !== undefined) return existing;
    const formatter = create(options);
    formatters.set(key, formatter);
    return formatter;
  };
}

function pseudoLocalize(message: string): string {
  const length = [...message.replace(PLACEHOLDER, "")].length;
  return `[${message}${"~".repeat(Math.ceil(length * 0.3))}]`;
}

/**
 * Catalogs use flat keys (e.g. settings-language.system) and English source
 * literals for type inference. Dev/test entry points can opt in to en-XA.
 */
export function createI18n<const Base extends Messages>(
  locale: SupportedLocale | "en-XA",
  catalogs: Catalogs<Base>,
  { allowPseudo = false, variant }: { allowPseudo?: boolean; variant?: string } = {},
) {
  const pseudo = locale === "en-XA" && allowPseudo;
  const effectiveLocale = locale === "en-XA" ? "en" : locale;
  const base: Messages = catalogs.en;
  const messages = catalogs[effectiveLocale] ?? base;
  const plurals = new Intl.PluralRules(effectiveLocale);
  const basePlurals = new Intl.PluralRules("en");
  const number = cachedFormatter((options?: Intl.NumberFormatOptions) => new Intl.NumberFormat(effectiveLocale, options));
  const dateTime = cachedFormatter((options?: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(effectiveLocale, options));
  const relativeTime = cachedFormatter((options?: Intl.RelativeTimeFormatOptions) => new Intl.RelativeTimeFormat(effectiveLocale, options));

  function render(message: string, params?: Values): string {
    const template = pseudo ? pseudoLocalize(message) : message;
    if (!params) return template;
    return template.replace(PLACEHOLDER, (match, name: string) =>
      Object.hasOwn(params, name) ? String(params[name]) : match,
    );
  }

  function lookup(catalog: Messages, key: string): string | undefined {
    return (variant ? catalog[`${key}.${variant}`] : undefined) ?? catalog[key];
  }

  return {
    t<Key extends MessageKey<Base>>(key: Key, ...[params]: MessageArguments<Base, Key>): string {
      return render(lookup(messages, key) ?? lookup(base, key) ?? key, params);
    },
    plural<Key extends BasePluralKey<MessageKey<Base>>>(key: Key, params: PluralArguments<Base, Key>): string {
      const { count } = params;
      const message = messages[`${key}_${plurals.select(count)}`]
        ?? messages[`${key}_other`]
        ?? base[`${key}_${basePlurals.select(count)}`]
        ?? base[`${key}_other`]
        ?? key;
      return render(message, { ...params, count: number().format(count) });
    },
    formatNumber(value: number | bigint, options?: Intl.NumberFormatOptions): string {
      return number(options).format(value);
    },
    formatDate(value: Date | number, options: Intl.DateTimeFormatOptions = { dateStyle: "medium" }): string {
      return dateTime(options).format(value);
    },
    formatDateToParts(value: Date | number, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormatPart[] {
      return dateTime(options).formatToParts(value);
    },
    formatTime(value: Date | number, options: Intl.DateTimeFormatOptions = { timeStyle: "short" }): string {
      return dateTime(options).format(value);
    },
    formatRelativeTime(value: number, unit: Intl.RelativeTimeFormatUnit, options?: Intl.RelativeTimeFormatOptions): string {
      return relativeTime(options).format(value, unit);
    },
  };
}
