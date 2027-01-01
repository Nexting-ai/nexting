import type { PaperRow } from "./workspace-model";

export function authorizationResult(row: PaperRow): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(row.result || row.error || "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch { return {}; }
}

export function authorizationStatus(row: PaperRow, displayState: string, expires: boolean): string {
  if (row.toolStatus === "interrupted") return "stopped";
  const result = authorizationResult(row);
  if (result.connected === true && row.toolStatus === "completed") return "connected";
  if (typeof result.authStatus === "string") return result.authStatus;
  if (["offline", "reconnecting", "unknown"].includes(displayState)) return "unconfirmed";
  if (row.appAuthorization?.status && row.appAuthorization.status !== "pending") return row.appAuthorization.status;
  if (displayState === "failed") return "failed";
  return expires ? "verifying" : "pending";
}
