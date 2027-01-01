import { desktopI18n } from "../../../electron/shared/desktop-i18n";
import Icon from "../../app/Icon";
import type { Language } from "../../lib/l10n";
import type { Signals } from "../workspace/EventSignals";

const attentionLabels = {
  approval: "hub-workspace.needsApproval",
  question: "hub-workspace.needsAnswer",
  attention: "hub-workspace.waitingForYou",
  decision: "workspace.events.decide",
  unread: "hub-workspace.completedUnread",
  failure: "workspace.taskPanel.taskFailed",
} as const;

export function HubSignals({ language, running, attention }: Signals & { language: Language }) {
  const { t } = desktopI18n(language);
  const label = attention && t(attentionLabels[attention]);
  return (
    <>
      {running && <span className="hub-proto-spinner" role="img" aria-label={t("hub-workspace.running")} />}
      {attention === "unread" ? (
        <span className="hub-proto-dot-unread" role="img" aria-label={label} />
      ) : attention ? (
        <span className={attention === "failure" ? "hub-proto-dot-failure" : "hub-proto-dot-orange"} role="img" aria-label={label} title={label}>
          <Icon name={attention === "failure" ? "circle-x" : attention === "question" ? "circle-help" : "circle-alert"} size={13} />
        </span>
      ) : null}
    </>
  );
}
