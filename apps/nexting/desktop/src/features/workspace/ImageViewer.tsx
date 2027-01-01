import { desktopI18n } from "../../../electron/shared/desktop-i18n";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useModalDialog } from "../../app/ui/use-modal-dialog";
import Icon from "../../app/Icon";
import type { Language } from "../../lib/l10n";
import type { ImageReference, ImageSource, ViewerImage } from "./paper-images";

/**
 * NextingAgentImageViewer (NextingAgentImageView.swift): name, zoom slider 1–4×, 适合窗口 and
 * close (Escape) over a scrollable canvas, min(800, screen − 80) × min(620, screen − 120).
 */
export default function ImageViewer({
  image,
  language,
  onClose,
  onSave,
  loadOriginal,
  onOpenOriginal,
}: {
  image: ViewerImage;
  language: Language;
  onClose: () => void;
  onSave?: (image: ImageSource) => Promise<boolean>;
  onOpenOriginal?: () => Promise<void>;
  loadOriginal?: (reference: ImageReference) => Promise<string>;
}) {
  const [zoom, setZoom] = useState(1);
  const [failed, setFailed] = useState(false);
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved" | "failed">("idle");
  const [openFailed, setOpenFailed] = useState(false);
  const saving = useRef(false);
  const opener = useRef(typeof document === "undefined" ? null : document.activeElement);
  const openedByKeyboard = useRef(
    typeof document !== "undefined" &&
      Boolean(
        document.activeElement instanceof HTMLElement &&
        document.activeElement.matches(":focus-visible"),
      ),
  );
  const dialog = useModalDialog();
  useLayoutEffect(() => {
    const el = dialog.current;
    if (!el) return;
    if (openedByKeyboard.current) {
      const slider = el.querySelector<HTMLElement>('input[type="range"]');
      if (slider) {
        slider.focus({ preventScroll: true });
        return;
      }
    }
    el.focus({ preventScroll: true });
  }, [dialog]);
  const mounted = useRef(true);
  const [originalSrc, setOriginalSrc] = useState<string>();
  const [originalFailed, setOriginalFailed] = useState(false);
  const original = useRef<Promise<string>>();
  const resolveOriginal = useCallback(() => {
    if (!image.reference) return Promise.resolve(image.src);
    if (!loadOriginal) return Promise.reject(new Error("image_unavailable"));
    if (original.current) return original.current;
    const request = loadOriginal(image.reference);
    original.current = request;
    setOriginalFailed(false);
    request.then(
      (src) => {
        if (original.current === request) {
          setFailed(false);
          setOriginalSrc(src);
        }
      },
      () => {
        if (original.current === request) {
          original.current = undefined;
          setOriginalFailed(true);
        }
      },
    );
    return request;
  }, [image.reference, image.src, loadOriginal]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (image.reference) void resolveOriginal().catch(() => undefined);
    return () => {
      original.current = undefined;
    };
  }, [image.reference, resolveOriginal]);
  const save = async () => {
    if (saving.current || !onSave) return;
    saving.current = true;
    setSaveState("saving");
    try {
      const src = image.reference ? await resolveOriginal() : image.src;
      if (!mounted.current) return;
      const saved = await onSave({ src, name: image.name });
      if (mounted.current) setSaveState(saved ? "saved" : "idle");
    } catch {
      if (mounted.current) setSaveState("failed");
    } finally {
      saving.current = false;
    }
  };
  const dismiss = () => {
    if (saving.current) return;
    dialog.current?.close();
    onClose();
    const target = opener.current;
    if (target?.isConnected && target instanceof HTMLElement) target.focus({ preventScroll: true });
  };
  const src = originalSrc ?? image.src;
  return (
    <dialog
      ref={dialog}
      tabIndex={-1}
      className="workspace-modal image-viewer"
      aria-modal="true"
      aria-label={image.name}
      onCancel={(event) => {
        event.preventDefault();
        dismiss();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) dismiss();
      }}
    >
      <div>
        <header className="image-viewer__bar">
          <span className="image-viewer__name">{image.name}</span>
          <div className="image-viewer__zoom">
            <button
              type="button"
              className="ctl ctl--sm ctl--icon"
              aria-label="Zoom out"
              disabled={zoom <= 1}
              onClick={() => setZoom((z) => Math.max(1, Math.round((z - 0.25) * 100) / 100))}
            >
              −
            </button>
            <input
              type="range"
              min={1}
              max={4}
              step={0.01}
              value={zoom}
              aria-label={desktopI18n(language).t("workspace.imageViewer.zoomLabel")}
              onChange={(event) => setZoom(Number(event.target.value))}
            />
            <button
              type="button"
              className="ctl ctl--sm ctl--icon"
              aria-label="Zoom in"
              disabled={zoom >= 4}
              onClick={() => setZoom((z) => Math.min(4, Math.round((z + 0.25) * 100) / 100))}
            >
              +
            </button>
            <span className="image-viewer__zoom-pct">{Math.round(zoom * 100)}%</span>
          </div>
          <button className="ctl" onClick={() => setZoom(1)}>
            {desktopI18n(language).t("workspace.imageViewer.fit")}
          </button>
          {onOpenOriginal && <button type="button" className="ctl"
            disabled={failed || !originalSrc}
            onClick={() => {
              setOpenFailed(false);
              void onOpenOriginal().catch(() => { if (mounted.current) setOpenFailed(true); });
            }}>{desktopI18n(language).t("workspace.rightSidebar.openExternal")}</button>}
          {onSave && <button
            className="ctl"
            aria-label={desktopI18n(language).t("dialogs.save-image")}
            disabled={(!image.reference && failed) || saveState === "saving"}
            onClick={save}
          >
            {saveState === "saving"
              ? desktopI18n(language).t("workspace.imageViewer.saving")
              : saveState === "saved"
                ? desktopI18n(language).t("workspace.imageViewer.saved")
                : desktopI18n(language).t("account-security.password.save")}
          </button>}
          <button
            className="ctl ctl--icon"
            autoFocus
            aria-label={desktopI18n(language).t("workspace.imageViewer.closeImage")}
            onClick={dismiss}
            disabled={saveState === "saving"}
          >
            <Icon name="close" size={14} />
          </button>
        </header>
        {openFailed && <p className="image-viewer__error" role="alert">
          {desktopI18n(language).t("workspace.files.couldNotOpenFile")}
        </p>}
        {saveState === "failed" && (
          <p className="image-viewer__error" role="alert">
            {desktopI18n(language).t("workspace.imageViewer.couldNotSave")}
          </p>
        )}
        {originalFailed && src && !failed && saveState !== "failed" && (
          <p className="image-viewer__error" role="status">
            {desktopI18n(language).t("workspace.imageViewer.imageUnavailable")}
          </p>
        )}
        <div className="image-viewer__canvas">
          {failed || (!src && originalFailed) ? (
            <p>{desktopI18n(language).t("workspace.imageViewer.imageUnavailable")}</p>
          ) : !src ? (
            <p>{desktopI18n(language).t("workspace.images.loadingImage")}</p>
          ) : (
            <img
              src={src}
              alt=""
              style={{ width: `${zoom * 100}%`, height: `${zoom * 100}%` }}
              onError={() => setFailed(true)}
            />
          )}
        </div>
      </div>
    </dialog>
  );
}
