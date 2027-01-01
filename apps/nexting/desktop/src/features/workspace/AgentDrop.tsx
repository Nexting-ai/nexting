import { useEffect, useRef, useState, type DragEvent } from "react";
import { desktopI18n } from "../../../electron/shared/desktop-i18n";
import Icon from "../../app/Icon";
import type { Language } from "../../lib/l10n";
import { AgentFileImage } from "./AgentImage";
import { previewForAgentFile, type AgentFile } from "./agent-files";
import { dropFailureCaption, DroppedFileError } from "./send-policy";
import "./agent-drop.css";

export function useAgentDrop(
  language: Language, scope: string, enabled: boolean, add: (files: File[]) => void | Promise<void>,
  imagesOnly = false,
) {
  const { t } = desktopI18n(language);
  const [over, setOver] = useState(false);
  const [error, setError] = useState<string>();
  const generation = useRef(0);
  useEffect(() => {
    setOver(false);
    setError(undefined);
    return () => { generation.current++; };
  }, [scope, enabled]);
  useEffect(() => {
    if (!over) return;
    const clear = () => setOver(false);
    const escape = (e: KeyboardEvent) => { if (e.key === "Escape") clear(); };
    window.addEventListener("blur", clear);
    window.addEventListener("dragend", clear);
    window.addEventListener("drop", clear, true);
    window.addEventListener("keydown", escape);
    return () => {
      window.removeEventListener("blur", clear);
      window.removeEventListener("dragend", clear);
      window.removeEventListener("drop", clear, true);
      window.removeEventListener("keydown", escape);
    };
  }, [over]);
  function accept(event: DragEvent<HTMLElement>) {
    if (!event.dataTransfer?.types.includes("Files")) return false;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = enabled ? "copy" : "none";
    return enabled;
  }
  const enter = (event: DragEvent<HTMLElement>) => { if (accept(event)) setOver(true); };
  return {
    handlers: {
      onDragEnter: enter, onDragOver: enter,
      onDragLeave(event: DragEvent<HTMLElement>) {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget))
          setOver(false);
      },
      async onDrop(event: DragEvent<HTMLElement>) {
        setOver(false);
        if (!accept(event)) return;
        setError(undefined);
        const current = ++generation.current;
        const data = event.dataTransfer;
        if (Array.from(data.items ?? []).some(item => item.webkitGetAsEntry?.()?.isDirectory))
          return setError(dropFailureCaption("drop_directory", language));
        const files = Array.from(data.files);
        if (!files.length) return setError(dropFailureCaption("file_unavailable", language));
        try {
          await add(files);
        } catch (err) {
          if (current !== generation.current) return;
          const code = err instanceof DroppedFileError ? err.failures[0]?.code : undefined;
          setError(dropFailureCaption(code ?? "file_unavailable", language));
        }
      },
    },
    overlay: enabled && over && <div className="agent-drop-overlay" role="status">
      <Icon name={imagesOnly ? "image" : "file"} size={38} />
      <strong>{t(imagesOnly ? "workspace.subagentWorkspacePane.dropImagesToAttach" : "text.nextingAgentDropFiles")}</strong>
    </div>,
    notice: error && <div role="alert" className="agent-drop-error">{error}
      <button type="button" onClick={() => setError(undefined)} aria-label={t("text.nextingAgentRemoveAttachment")}>
        <Icon name="close" size={14} />
      </button>
    </div>,
  };
}

export function AgentFileCards({ files, language, remove, busy }: {
  files: AgentFile[]; language: Language; remove: (path: string) => void; busy: boolean;
}) {
  const { t } = desktopI18n(language);
  if (!files.length) return null;
  return <div className="agent-file-cards" role="list" aria-label={t("workspace.bench.files")}>
    {files.map(item => {
      const { name, size, path } = item;
      const preview = previewForAgentFile(item);
      const ext = name.match(/\.([\w]{1,10})$/)?.[1]?.toUpperCase();
      const bytes = size < 1024 ? size + " B" : size < 1048576
        ? Math.round(size / 1024) + " KB" : (size / 1048576).toFixed(1) + " MB";
      return <div key={path} className="agent-file-card" role="listitem" title={path}>
        {preview ? <AgentFileImage file={preview} language={language} /> :
          <span data-ext={ext}><Icon name="file" size={19} /></span>}
        <div><strong>{name}</strong><small>{ext ? ext + " · " : ""}{bytes}</small></div>
        <button type="button" onClick={() => remove(path)} disabled={busy}
          aria-label={t("workspace.view.removeAttachment", { name })}><Icon name="close" size={13} /></button>
      </div>;
    })}
  </div>;
}
