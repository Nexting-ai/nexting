import { createDesktopLookup } from "./desktop-lookup";
import type { createI18n, MessageArguments } from "../../../../../shared/i18n/runtime";
import { DESKTOP_CATALOGS } from "../../src/lib/l10n/catalogs.generated";

type Base = typeof DESKTOP_CATALOGS.en;
export type DesktopI18n = ReturnType<typeof createI18n<Base>>;
export type DesktopMessageArguments<Key extends keyof Base> = MessageArguments<Base, Key>;

type UnqualifiedKey<Key, Prefix extends string> = Key extends `${Prefix}.${infer Suffix}`
  ? Suffix extends `${string}.${string}`
    ? never
    : Suffix
  : never;
export type DesktopKey<Prefix extends string> = UnqualifiedKey<keyof Base, Prefix>;
export type PlainDesktopMessageKey = {
  [Key in keyof Base]: DesktopMessageArguments<Key> extends [] ? Key : never;
}[keyof Base];

export const desktopI18n = createDesktopLookup(DESKTOP_CATALOGS);
