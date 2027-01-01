export function normalizeTerminalErrorCode(
  error: unknown,
  fallback = "workspace_terminal_unavailable",
): string {
  const value =
    typeof error === "object" && error
      ? "code" in error && typeof error.code === "string"
        ? error.code
        : "message" in error
          ? error.message
          : undefined
      : error;
  const message = typeof value === "string" ? value.trim() : "";
  const native = message.match(/workspace_terminal_[a-z_]+/)?.[0];
  if (native) return native;
  return (typeof error === "string" || error instanceof Error) && message ? message : fallback;
}

export function terminalErrorMessageKey(code: string | null) {
  const trimmed = code?.trim() ?? "";
  if (!trimmed) return "workspace.rightSidebar.terminalUnavailable";
  if (code === "workspace_terminal_session_busy" || code === "session_externally_occupied")
    return "workspace.bench.busy";
  if (code === "session_dual_conflict") return "workspace.bench.conflict";
  if (code === "controller_changed")
    return "workspace.bench.unverified";
  switch (trimmed) {
    case "workspace_terminal_cwd_missing":
    case "workspace_terminal_cwd_invalid":
      return "workspace.rightSidebar.terminalCwdMissing";
    case "workspace_terminal_not_granted":
      return "workspace.rightSidebar.terminalNotGranted";
    case "workspace_terminal_codex_selection_changed":
      return "workspace.codex.selectionChanged";
    case "workspace_terminal_limit":
      return "workspace.rightSidebar.terminalLimit";
    case "workspace_terminal_unsupported":
    case "workspace_terminal_unavailable":
      return "workspace.rightSidebar.terminalUnavailable";
    default:
      return "workspace.rightSidebar.terminalStartFailed";
  }
}

export function isFolderTerminalError(code: string | null): boolean {
  const trimmed = code?.trim() ?? "";
  return (
    trimmed === "workspace_terminal_cwd_missing" ||
    trimmed === "workspace_terminal_cwd_invalid" ||
    trimmed === "workspace_terminal_not_granted"
  );
}
