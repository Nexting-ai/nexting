export const GROK_PERMISSION_MODES = [
  "always-approve",
  "auto",
  "acceptEdits",
  "ask",
] as const;

export type GrokPermissionMode = (typeof GROK_PERMISSION_MODES)[number];

export const GROK_PERMISSION_SEED: GrokPermissionMode = "always-approve";

export type GrokSessionMeta =
  | { yoloMode: true }
  | { autoMode: true }
  | { permissionMode: "acceptEdits" | "default" };

export function isGrokPermissionMode(v: string): v is GrokPermissionMode {
  return (GROK_PERMISSION_MODES as readonly string[]).includes(v);
}

export function grokSessionMeta(mode: string): GrokSessionMeta {
  if (!isGrokPermissionMode(mode)) {
    throw new Error(`unknown grok permission: ${mode}`);
  }
  if (mode === "always-approve") return { yoloMode: true };
  if (mode === "auto") return { autoMode: true };
  if (mode === "acceptEdits") return { permissionMode: "acceptEdits" };
  return { permissionMode: "default" };
}

/** Older phones still send acceptEdits. Grok has no such mode (its docs:
 *  no equivalent of Claude's acceptEdits) and runs the session as ask, so
 *  that is what Nexting records and reports. */
export function grokEffectivePermission(mode: string): string {
  return mode === "acceptEdits" ? "ask" : mode;
}

export function isAlwaysApprove(mode: string): boolean {
  return mode === "always-approve";
}

/** Leader / serve argv must never carry these. */
export const FORBIDDEN_LEADER_FLAGS = [
  "--always-approve",
  "--yolo",
  "--permission-mode",
] as const;

/** Modes a running session can switch to. Matches the official TUI Shift+Tab
 *  cycle (Normal / Auto-review / Always-approve). Grok has no acceptEdits. */
export const GROK_LIVE_PERMISSION_MODES = [
  "always-approve",
  "auto",
  "ask",
] as const;

export type GrokLivePermissionMode =
  (typeof GROK_LIVE_PERMISSION_MODES)[number];

export function isGrokLivePermissionMode(
  v: string,
): v is GrokLivePermissionMode {
  return (GROK_LIVE_PERMISSION_MODES as readonly string[]).includes(v);
}

/** Params for `_x.ai/yolo_mode_changed`, the notification the official TUI
 *  sends for Ctrl+O / Shift+Tab. `session/load` `_meta.autoMode: false` does
 *  not leave auto, so a mid-session switch must use this notification. */
export function grokLiveModeParams(
  mode: GrokLivePermissionMode,
): { yolo_mode: boolean; auto_mode?: boolean } {
  if (mode === "always-approve") return { yolo_mode: true };
  if (mode === "auto") return { yolo_mode: false, auto_mode: true };
  return { yolo_mode: false, auto_mode: false };
}

export type GrokKnownPermission = { mode: string; atMs: number };
export type GrokObservedYolo = { enabled: boolean; atMs: number };

/** Mode the phone may show for a session. Grok persists only the yolo bit
 *  (`events.jsonl`); auto/ask are known only when Nexting set them. Unknown
 *  stays undefined — never fall back to the new-session default. */
export function grokReportedPermission(
  known: GrokKnownPermission | undefined,
  observed: GrokObservedYolo | undefined,
): string | undefined {
  if (!observed) return known?.mode;
  if (known && known.atMs >= observed.atMs) return known.mode;
  if (observed.enabled) return "always-approve";
  if (known && known.mode !== "always-approve") return known.mode;
  return undefined;
}
