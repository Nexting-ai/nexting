import type { DesktopKey, DesktopMessageArguments } from "../../../electron/shared/desktop-i18n";
import { windowI18n } from "../../../electron/shared/window-i18n";

export type DictationText = DesktopKey<"dictation">;

export function dt<Key extends DictationText>(key: Key, language: string, ...args: DesktopMessageArguments<`dictation.${Key}`>): string {
  return windowI18n(language).t(`dictation.${key}`, ...args);
}
