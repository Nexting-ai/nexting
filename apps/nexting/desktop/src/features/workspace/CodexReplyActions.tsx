import { createPortal } from "react-dom";
import { useEffect, useState, type ReactNode } from "react";
import { desktopI18n } from "../../../electron/shared/desktop-i18n";
import type { WorkspaceReadFileResult } from "../../../electron/shared/workspace-inspector";
import Icon from "../../app/Icon";
import { useModalDialog } from "../../app/ui/use-modal-dialog";
import type { Language } from "../../lib/l10n";
import { invoke } from "../../lib/native";
import MarkdownContent from "./MarkdownContent";

// The transcript is untrusted. Only a click may request a bounded preview.
// The main process still resolves symlinks and checks the current folder grants.
export function localDocument(href?: string) {
  if (!href?.startsWith("/") || href.startsWith("//")) return;
  try {
    const path = decodeURIComponent(href);
    if (/[\\?#:\x00-\x1f\x7f]/.test(path) || !/\.(md|markdown|txt)$/i.test(path)) return;
    const parts = path.slice(1).split("/");
    if (parts.length < 2 || parts.some(s => s === ".." || s === "." || !s)) return;
    return path;
  } catch { return; }
}

export function CodexDocumentLink({ path, children, language, accountId, sourceDeviceId }: {
  path: string; children: ReactNode; language: Language; accountId?: string; sourceDeviceId?: string;
}) {
  const [open, setOpen] = useState(false);
  const [file, setFile] = useState<WorkspaceReadFileResult | "error" | "denied">();
  const [attempt, setAttempt] = useState(0);
  const [picking, setPicking] = useState(false);
  const pick = async () => {
    setPicking(true);
    try {
      const result = await invoke<{ selected: string | null }>("computer_pick_folder", { accountId, sourceDeviceId });
      if (result.selected) { setFile(undefined); setAttempt(n => n + 1); }
    } catch { setFile("error"); }
    finally { setPicking(false); }
  };
  const dialog = useModalDialog(open);
  const name = path.slice(path.lastIndexOf("/") + 1);
  const { t } = desktopI18n(language);
  useEffect(() => {
    if (!open) return;
    let stale = false;
    void invoke<WorkspaceReadFileResult>("workspace_read_file", {
      root: path.slice(0, path.lastIndexOf("/")), relativePath: name,
    }).then(value => { if (!stale) setFile(value); }, reason => {
      if (!stale) setFile(reason === "workspace_not_granted" ? "denied" : "error");
    });
    return () => { stale = true; };
  }, [open, path, name, attempt]);
  return <>
    <button type="button" className="codex-document" title={path} aria-haspopup="dialog"
      onClick={() => { setFile(undefined); setOpen(true); }}>
      <Icon name="file" size={14} />{children}
    </button>
    {open && createPortal(<dialog className="codex-preview" ref={dialog} aria-label={name} onCancel={() => setOpen(false)}>
      <header><strong>{name}</strong>
        <button className="ctl ctl--icon" type="button" aria-label={t("text.close")} onClick={() => setOpen(false)}>
          <Icon name="close" size={16} />
        </button>
      </header>
      {!file ? <span role="status">{t("workspace.files.opening")}</span>
        : file === "denied" ? <>
          <p role="alert">{t("workspace.files.couldNotOpenFile")} · {t("workspace.files.fileOutsideAuthorizedFolders")}</p>
          <p><code>{path.slice(0, path.lastIndexOf("/"))}</code></p>
          {accountId && sourceDeviceId && <button type="button" className="ctl" disabled={picking}
            onClick={() => void pick()}>{t("text.computerHarnessFolders")}</button>}
        </> : file === "error" || file.kind !== "text" ? <span role="alert">{t("workspace.files.couldNotOpenFile")}</span>
        : <div className="chat-markdown">
          {file.truncated && <p role="status">{t("workspace.rightSidebar.truncatedNotice")}</p>}
          {/\.txt$/i.test(name) ? <pre>{file.content}</pre>
            : <MarkdownContent components={{
              a: ({ children }) => <span>{children}</span>, img: ({ alt }) => <span>{alt}</span>,
            }}>{file.content}</MarkdownContent>}
        </div>}
    </dialog>, document.body)}
  </>;
}
