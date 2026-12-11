import { createHash } from "node:crypto";

export type CodexModelSelection = { model: string; effort: string | null; serviceTier: string | null };
export type CodexSettingsSnapshot = CodexModelSelection & { revision: string; writable: boolean };
export type CodexSettingsRequest = { requestId: string; sessionId: string; action: "read" | "update"; intent: string };
export type CodexSettingsResult = {
  status: "current" | "applied" | "conflict" | "unavailable" | "unconfirmed" | "invalid";
  settings: CodexSettingsSnapshot | null;
};
function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}
function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}
/** Next-turn settings precede legacy and previous-turn fields. Explicit null
 * means default, never inherit a previous effort or speed. */
export function desktopModelSelection(state: Record<string, unknown>): CodexModelSelection | null {
  const settings = record(state.latestThreadSettings);
  const model = text(settings.model) ?? text(state.latestModel);
  if (!model) return null;
  return { model,
    effort: text(Object.hasOwn(settings, "effort") ? settings.effort : state.latestReasoningEffort),
    serviceTier: text(settings.serviceTier) === "default" ? null : text(settings.serviceTier) };
}
export function settingsRevision(scope: string, revision: number, selection: CodexModelSelection): string {
  return createHash("sha256").update(JSON.stringify([scope, revision, selection])).digest("hex");
}
export function parseSettingsIntent(intent: string): { expectedRevision: string; selection: CodexModelSelection } | null {
  try {
    const value = record(JSON.parse(intent)); const s = record(value.selection);
    if (typeof value.expectedRevision !== "string" || !/^[a-f0-9]{64}$/.test(value.expectedRevision) ||
        !text(s.model) || String(s.model).length > 128 ||
        !(s.effort === null || (typeof s.effort === "string" && s.effort.length <= 64)) ||
        !(s.serviceTier === null || (typeof s.serviceTier === "string" && s.serviceTier.length <= 64))) return null;
    return { expectedRevision: value.expectedRevision, selection: {
      model: String(s.model), effort: s.effort as string | null,
      serviceTier: s.serviceTier === "default" ? null : s.serviceTier as string | null } };
  } catch { return null; }
}
