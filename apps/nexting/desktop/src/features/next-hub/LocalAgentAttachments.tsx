import { AgentFileImage } from "../workspace/AgentImage";
import { useRef, useState } from "react";
import { CODEX_IMAGE_BYTES, CODEX_IMAGE_COUNT, CODEX_IMAGE_TYPES } from "../../../electron/shared/codex-images";
import { desktopI18n } from "../../../electron/shared/desktop-i18n";
import { AgentFileCards } from "../workspace/AgentDrop";
import { splitAgentFiles, type AgentFile } from "../workspace/agent-files";
import { dropFailureCaption } from "../workspace/send-policy";
import Icon from "../../app/Icon";
import type { Language } from "../../lib/l10n";

export function useLocalAgentAttachments(
  language: Language, files: File[], change: (files: File[]) => void,
  docs: AgentFile[], changeDocs: (docs: AgentFile[]) => void, enabled: boolean, nativeImages: boolean, busy: boolean,
) {
  const { t } = desktopI18n(language);
  const input = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string>();
  const add = (picked: File[]) => {
    if (!enabled || busy || !picked.length) return;
    let parts;
    try {
      parts = splitAgentFiles(picked, docs, nativeImages);
    } catch (err) {
      return setError(dropFailureCaption(err instanceof Error ? err.message : "", language));
    }
    if (files.length + parts.images.length > CODEX_IMAGE_COUNT)
      return setError(t("workspace.subagentWorkspacePane.youCanAttachUpTo8Images"));
    for (const file of parts.images) {
      if (!CODEX_IMAGE_TYPES.includes(file.type))
        return setError(t("workspace.subagentWorkspacePane.onlyPNGJPEGWebPOrGIFImages"));
      if (!file.size) return setError(t("workspace.subagentWorkspacePane.thisImageCouldntBeReadOrHas"));
      if (file.size > CODEX_IMAGE_BYTES) return setError(t("hub-workspace.attachmentsMustBe5MBOrSmaller"));
    }
    setError(undefined);
    changeDocs(parts.documents);
    change([...files, ...parts.images]);
  };
  return {
    error, setError, add,
    button: enabled && <button type="button" className="ctl ctl--icon"
      title={t("workspace.view.addAttachment")} aria-label={t("workspace.view.addAttachment")}
      disabled={busy} onClick={() => input.current?.click()}>
      <Icon name="plus" size={16} />
    </button>,
    previews: enabled && <>
      <input ref={input} type="file" multiple hidden disabled={busy}
        onChange={event => {
          const picked = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = "";
          add(picked);
        }} />
      <AgentFileCards files={docs} language={language} busy={busy} remove={path => {
        changeDocs(docs.filter(item => item.path !== path));
        setError(undefined);
      }} />
      {!!files.length && <div className="subagent-pane__attachments"
        aria-label={t("workspace.subagentWorkspacePane.attachedImages")}>
        {files.map((file, index) => (
          <div className="subagent-pane__attachment" key={index + file.name} title={file.name}>
            <AgentFileImage file={file} language={language} />
            <button type="button" className="subagent-pane__attachment-remove" disabled={busy}
              aria-label={t("workspace.subagentWorkspacePane.removeImageName", { name: file.name })}
              onClick={() => { change(files.filter((_, i) => i !== index)); setError(undefined); }}>
              <Icon name="close" size={11} />
            </button>
          </div>
        ))}
      </div>}
    </>,
  };
}
