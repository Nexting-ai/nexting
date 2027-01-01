import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { desktopI18n } from "../../../electron/shared/desktop-i18n";
import type { Language } from "../../lib/l10n";
import type { ImageSource } from "./paper-images";
import ImageViewer from "./ImageViewer";

type Props = {
  src: string;
  name: string;
  language: Language;
  history?: boolean;
  onError?: () => void;
  onSave?: (image: ImageSource) => Promise<boolean>;
};

export function AgentImage({ src, name, language, history, onError, onSave }: Props) {
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!open || !button.current) return;
    // A kept-alive conversation can become hidden without unmounting.
    const observer = new ResizeObserver(([entry]) => {
      if (!entry.contentRect.width) setOpen(false);
    });
    observer.observe(button.current);
    return () => observer.disconnect();
  }, [open]);
  const { t } = desktopI18n(language);
  const label = name || t("dialogs.image-filter");
  if (failed) return <span className="subagent-pane__attachment-fallback">{t("workspace.imageViewer.imageUnavailable")}</span>;
  return <>
    <button type="button" className={history ? "agent-image agent-image--history" : "agent-image"}
      ref={button} aria-haspopup="dialog" title={label} onClick={() => setOpen(true)}>
      <img className={history ? "subagent-pane__image" : undefined} src={src} alt={label} loading={history ? "lazy" : "eager"} draggable={false}
        onError={() => { setOpen(false); setFailed(true); onError?.(); }} />
    </button>
    {open && createPortal(<ImageViewer image={{ src, name: label }} language={language} onSave={onSave}
      onClose={() => setOpen(false)} />, document.body)}
  </>;
}

export function AgentFileImage({ file, language }: { file: File; language: Language }) {
  const [image, setImage] = useState<{ file: File; src: string }>();
  useEffect(() => {
    const src = URL.createObjectURL(file);
    setImage({ file, src });
    return () => URL.revokeObjectURL(src);
  }, [file]);
  return image?.file === file
    ? <AgentImage key={image.src} src={image.src} name={file.name} language={language} />
    : null;
}
