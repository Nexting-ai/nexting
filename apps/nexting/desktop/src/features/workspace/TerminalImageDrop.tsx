import { useEffect, useState } from "react";
import { CODEX_IMAGE_BYTES, CODEX_IMAGE_COUNT, CODEX_IMAGE_TYPES } from "../../../electron/shared/codex-images";
import { desktopI18n } from "../../../electron/shared/desktop-i18n";
import Icon from "../../app/Icon";
import type { Language } from "../../lib/l10n";
import { useAgentDrop } from "./AgentDrop";
import { AgentFileImage } from "./AgentImage";

// Staging is renderer-only. A deliberate paste uses the current terminal's
// existing attachment path and never appends Return to the prompt.
export function useTerminalImageDrop(language: Language, scope: string, enabled: boolean,
  paste: (files: File[]) => Promise<boolean | undefined>) {
  const { t } = desktopI18n(language);
  const [draft, setDraft] = useState<{ scope: string; files: File[] }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const files = draft?.scope === scope ? draft.files : [];
  useEffect(() => {
    setDraft(undefined);
    setError(undefined);
  }, [scope]);
  const drop = useAgentDrop(language, scope, enabled && !busy, picked => {
    if (files.length + picked.length > CODEX_IMAGE_COUNT)
      return setError(t("workspace.subagentWorkspacePane.youCanAttachUpTo8Images"));
    if (picked.some(file => !CODEX_IMAGE_TYPES.includes(file.type)))
      return setError(t("workspace.subagentWorkspacePane.onlyPNGJPEGWebPOrGIFImages"));
    if (picked.some(file => !file.size))
      return setError(t("workspace.subagentWorkspacePane.thisImageCouldntBeReadOrHas"));
    if (picked.some(file => file.size > CODEX_IMAGE_BYTES))
      return setError(t("hub-workspace.attachmentsMustBe5MBOrSmaller"));
    setError(undefined);
    setDraft({ scope, files: [...files, ...picked] });
  }, true);
  async function insert() {
    if (!enabled || busy || !files.length) return;
    setBusy(true);
    try {
      if (await paste(files)) setDraft(current => current === draft ? undefined : current);
    } finally { setBusy(false); }
  }
  return {
    handlers: drop.handlers,
    content: enabled && <>
      {drop.overlay}{drop.notice}
      {error && <div role="alert" className="agent-drop-error">{error}
        <button type="button" onClick={() => setError(undefined)} aria-label={t("text.close")}>
          <Icon name="close" size={14} />
        </button>
      </div>}
      {!!files.length && <div className="agent-terminal-images">
        <div className="subagent-pane__attachments">
          {files.map((file, index) => <div className="subagent-pane__attachment" key={index}>
            <AgentFileImage file={file} language={language} />
            <button type="button" className="subagent-pane__attachment-remove" disabled={busy}
              aria-label={t("workspace.subagentWorkspacePane.removeImageName", { name: file.name })}
              onClick={() => { setDraft({ scope, files: files.filter((_, i) => i !== index) }); setError(undefined); }}>
              <Icon name="close" size={11} />
            </button>
          </div>)}
        </div>
        <button type="button" className="ctl" disabled={busy} onClick={() => void insert()}>
          {t("workspace.rightSidebar.terminalPaste")}
        </button>
      </div>}
    </>,
  };
}
