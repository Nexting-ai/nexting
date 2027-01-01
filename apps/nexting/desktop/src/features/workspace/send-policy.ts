import { desktopI18n } from "../../../electron/shared/desktop-i18n";
import type { Language } from "../../lib/l10n";
/**
 * The leading code token. The main process decorates non-2xx answers as
 * `code (status): message` (electron/main/computer/local-client.ts), and some
 * native failures reject with a bare string.
 */
export function errorCode(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return /^[A-Za-z0-9_-]+/.exec(message.trim())?.[0] ?? message;
}
export class DroppedFileError extends Error {
  constructor(readonly failures: Array<{ file: File; code: string }>) {
    super(failures[0]?.code ?? "file_unavailable");
  }
}

export function dropFailureCaption(code: string, language: Language): string {
  if (code === "attachment_too_large") return desktopI18n(language).t("workspace.drop.fileTooLarge");
  if (code === "drop_directory") return desktopI18n(language).t("workspace.drop.useWorkspace");
  if (code === "drop_not_found") return desktopI18n(language).t("workspace.drop.notFound");
  if (["drop_system_location", "grant_denied", "EACCES", "EPERM"].includes(code)) return desktopI18n(language).t("workspace.drop.readDenied");
  if (code === "unsupported_image_type") return desktopI18n(language).t("workspace.drop.unsupportedImage");
  return desktopI18n(language).t("workspace.drop.readFailed");
}
