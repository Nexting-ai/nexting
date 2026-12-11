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

export function isAlwaysApprove(mode: string): boolean {
  return mode === "always-approve";
}

/** Leader / serve argv must never carry these. */
export const FORBIDDEN_LEADER_FLAGS = [
  "--always-approve",
  "--yolo",
  "--permission-mode",
] as const;
