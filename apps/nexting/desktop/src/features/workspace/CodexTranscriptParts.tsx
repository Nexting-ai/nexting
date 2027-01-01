import { desktopI18n } from "../../../electron/shared/desktop-i18n";
import type { Language } from "../../lib/l10n";
import Icon from "../../app/Icon";
import type { PaperRow } from "./workspace-model";

/** Preserve the native pairing, including repeated questions. These are
 * quoted history, never controls or executable Markdown. */
export function CodexQuestionReplies({ replies }: { replies: NonNullable<PaperRow["questionReplies"]> }) {
  return <>{replies.map(({ question, answer }, index) => (
    <div className="codex-reply" key={index}>
      <div className="codex-reply__question">{question}</div>
      <div>{answer}</div>
    </div>
  ))}</>;
}

export function CodexSubagentActivity({ activity, language }: {
  activity: NonNullable<PaperRow["codexSubagent"]>; language: Language;
}) {
  const { t } = desktopI18n(language);
  const name = activity.name || t("workspace.workspaceToolbar.summarySubagents");
  return <p className="codex-subagent">
    <Icon name="agents" size={16} />
    <span dir="auto">{t(({ started: "workspace.codex.subagentStarted", completed: "workspace.codex.subagentCompleted",
      interrupted: "workspace.codex.subagentInterrupted" } as const)[activity.kind], { name })}</span>
  </p>;
}

export function CodexCompaction({ language }: { language: Language }) {
  return <div className="codex-compaction">
    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none"
      stroke="currentColor" strokeLinecap="round" strokeLinejoin="round">
      <path d="M5 2H3a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h2M11 2h2a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1h-2M6 5h5M5 8h5M6 11h3" />
    </svg>
    {desktopI18n(language).t("workspace.tool.contextCompacted")}
  </div>;
}
