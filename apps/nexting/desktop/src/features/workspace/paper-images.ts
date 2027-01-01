import { desktopI18n } from "../../../electron/shared/desktop-i18n";
import type { Language } from "../../lib/l10n";

/** NextingAgentImageReference: an attachment id (harness route) or an absolute local path. */
export type ImageReference = { source: string; attachment: boolean };
export type ImageSource = { src: string; name: string };
export type ViewerImage = ImageSource & { reference?: ImageReference };

export const PAPER_THUMBNAIL_EDGE = 640;

/** NextingAgentImageView.swift thumbnail failure captions. */
export function imageFailureCaption(code: string, language: Language): string {
  if (code === "image_outside_grants")
    return desktopI18n(language).t("workspace.images.imageOutsideGrantedFolders");
  if (code === "image_too_large" || code === "image_thumbnail_too_large")
    return desktopI18n(language).t("workspace.images.imageTooLargePreview");
  return desktopI18n(language).t("workspace.imageViewer.imageUnavailable");
}
