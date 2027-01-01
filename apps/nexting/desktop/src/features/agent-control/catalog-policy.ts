import { desktopI18n } from "../../../electron/shared/desktop-i18n";
import type { Language } from "../../lib/l10n";
import type { AgentSession, Engine } from "./agent-model";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export type CatalogEmpty = "noConversations" | "noSearchResults" | "loadFailed" | "signedOut" | "unavailable";

/** Both desktop platforms show the project name; the full path stays available on hover. */
export const projectName = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path;
const officialThreadId = (raw: string | undefined) => (raw && UUID.test(raw.trim()) ? raw.trim() : null);
export function idCopy(engine: Engine, session: AgentSession): string {
  if ((engine === "kimi" && session.source === "kap") || engine === "pi") return session.nativeSessionId ?? session.key;
  return engine === "cursor" ? officialThreadId(session.resumeId) ?? officialThreadId(session.key) ?? session.key : session.key;
}
export function emptyKind(i: { visibleSectionCount: number; searching: boolean; loadFailed: boolean; signedOut: boolean; loading: boolean; unavailable: boolean }): CatalogEmpty | null {
  if (i.visibleSectionCount > 0 || i.loading) return null;
  if (i.signedOut) return "signedOut";
  if (i.loadFailed) return "loadFailed";
  if (i.unavailable) return "unavailable";
  return i.searching ? "noSearchResults" : "noConversations";
}
export function emptyMessage(kind: CatalogEmpty, language: Language): string {
  switch (kind) {
    case "unavailable": return desktopI18n(language).t("agents.sessionCatalog.unavailable");
    case "noConversations": return desktopI18n(language).t("agents.sessionCatalog.noConversationsYet");
    case "noSearchResults": return desktopI18n(language).t("agents.sessionCatalog.noMatchingConversations");
    case "loadFailed": return desktopI18n(language).t("agents.sessionCatalog.couldnTLoadConversations");
    case "signedOut": return desktopI18n(language).t("agents.sessionCatalog.signExpired");
  }
}
// Phones append `<!-- nexting-send:… -->` to what they send; bridges older than
// the fix still put it in titles taken from the first message.
const SEND_MARKER = /<!--\s*nexting-send:[A-Za-z0-9-]+\s*-->/g;
export const sidebarTitle = (engine: Engine, session: AgentSession) => {
  const title = session.displayName.replace(SEND_MARKER, "").trim();
  return (engine === "codex" && session.nameSource === "user-text") || !title ? session.key.slice(0, 8) : title;
};
/** Use the same catalog clock when selecting, sorting and displaying a conversation.
 * Codex's recency includes activity from its other supported clients. */
export function catalogActivityAt(row: AgentSession, now = Date.now()): number {
  for (const stamp of [row.recencyAt, row.lastActiveAt, row.updatedAt, row.lastAgentMessageAt]) {
    if (!stamp) continue;
    const at = Date.parse(stamp);
    if (at > 0 && at <= now) return at;
  }
  return 0;
}
export function timeAgo(stamp: number, language: Language, now: number): string {
  if (!Number.isFinite(stamp)) return "";
  const { t } = desktopI18n(language);
  const seconds = Math.max(0, (now - stamp) / 1000);
  return seconds < 60 ? t("agents.sessionCatalog.justNow")
    : seconds < 3600 ? t("agents.sessionCatalog.mAgo", { value: Math.floor(seconds / 60) })
      : seconds < 86400 ? t("agents.sessionCatalog.hAgo", { value: Math.floor(seconds / 3600) })
        : t("agents.sessionCatalog.dAgo", { value: Math.floor(seconds / 86400) });
}
export function subtitle(session: AgentSession, language: Language, now: Date): string {
  const path = (session.cwd || session.projectPath).trim();
  const projectPath = path ? "/" + projectName(path) : "";
  const project = session.source === "kap" ? `${projectPath} · ${desktopI18n(language).t("agents.sessionCatalog.computerService")}` : projectPath;
  const time = timeAgo(Date.parse(session.lastActiveAt ?? session.updatedAt ?? ""), language, now.getTime());
  return [project, time].filter(Boolean).join(" · ");
}
/** Keep the observation separate from its translated label. */
export function catalogActivity(engine: Engine, session: AgentSession) {
  if (session.archived) return;
  const flags = new Set(session.activeFlags ?? []);
  if (flags.has("waitingOnApproval") || session.status === "pending") return "approval";
  if (flags.has("waitingOnUserInput")) return "input";
  if (engine === "grok" ? session.activity === "working" : session.status === "running") return "working";
}
export const sectionTitle = (kind: "pinned" | "archived" | "legacy", language: Language) =>
  kind === "pinned" ? desktopI18n(language).t("agents.sessionCatalog.pinned") : kind === "archived" ? desktopI18n(language).t("text.nextingAgentShowArchived") : desktopI18n(language).t("agents.sessionCatalog.previousBackgroundTasks");
