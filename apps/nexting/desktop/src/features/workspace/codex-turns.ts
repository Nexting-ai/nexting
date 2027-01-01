import { desktopI18n } from "../../../electron/shared/desktop-i18n";
import type { Language } from "../../lib/l10n";

export function workDuration(ms: number, language: Language) {
  const seconds = Math.max(1, Math.floor(ms / 1000));
  if (language.startsWith("zh")) {
    const unit = (value: number, unit: string) =>
      new Intl.NumberFormat(language, { style: "unit", unit, unitDisplay: "short" }).format(value);
    return [seconds >= 60 && unit(Math.floor(seconds / 60), "minute"),
      seconds % 60 && unit(seconds % 60, "second")].filter(Boolean).join(" ");
  }
  const { t } = desktopI18n(language);
  const minutes = String(Math.floor(seconds / 60));
  if (seconds < 60) return t("hub-workspace.s", { p0: String(seconds) });
  if (seconds % 60 === 0) return t("hub-workspace.m", { p0: minutes });
  return t("hub-workspace.mS", { p0: minutes, p1: String(seconds % 60) });
}
