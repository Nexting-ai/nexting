import {
  ManagedPtyError,
  type WorkspaceIsolationMode,
  type WorkspaceIsolationRequest,
} from "./protocol.js";

export const WORKSPACE_ISOLATION_MODES: readonly WorkspaceIsolationMode[] = [
  "inherit",
  "share",
  "branch",
] as const;

const WORKSPACE_ISOLATION_MODE_SET = new Set<string>(WORKSPACE_ISOLATION_MODES);

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f-\x9f]/;
const SAFE_GIT_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const WORKSPACE_ISOLATION_ID_RE = /^(?:ws_[A-Za-z0-9_-]{1,64}|inherit:pty_[A-Za-z0-9_-]{1,64})$/;
const MAX_LABEL_LENGTH = 80;

export function isWorkspaceIsolationMode(value: unknown): value is WorkspaceIsolationMode {
  return typeof value === "string" && WORKSPACE_ISOLATION_MODE_SET.has(value);
}

/**
 * Validate a git ref or branch name fail-closed against option injection,
 * control characters, range syntax (`..`), and invalid git ref formats.
 */
export function validateWorkspaceGitRef(
  value: unknown,
  field: "baseRef" | "branchName",
): string {
  const errorCode = field === "baseRef" ? "invalid_workspace_ref" : "invalid_workspace_branch";
  if (typeof value !== "string") {
    throw new ManagedPtyError(errorCode, `${field} must be a non-empty string`);
  }
  if (CONTROL_CHAR_RE.test(value) || /\s/.test(value)) {
    throw new ManagedPtyError(
      errorCode,
      `${field} must not contain whitespace or control characters`,
    );
  }
  if (value.length === 0 || value.length > 200) {
    throw new ManagedPtyError(
      errorCode,
      `${field} must be a non-empty string of at most 200 characters`,
    );
  }
  if (value.startsWith("-")) {
    throw new ManagedPtyError(errorCode, `${field} must not start with '-'`);
  }
  if (
    value.includes("..") ||
    value.includes("//") ||
    value.includes("@{") ||
    value.includes("/.") ||
    value.startsWith("/") ||
    value.endsWith("/") ||
    value.endsWith(".") ||
    value.endsWith(".lock") ||
    value.includes(".lock/")
  ) {
    throw new ManagedPtyError(errorCode, `${field} contains forbidden git ref syntax`);
  }
  if (!SAFE_GIT_REF_RE.test(value)) {
    throw new ManagedPtyError(
      errorCode,
      `${field} must contain only safe git ref characters [A-Za-z0-9._/-]`,
    );
  }
  return value;
}

export function validateWorkspaceLabel(value: unknown): string {
  if (typeof value !== "string") {
    throw new ManagedPtyError("invalid_workspace_isolation", "label must be a string");
  }
  if (CONTROL_CHAR_RE.test(value)) {
    throw new ManagedPtyError(
      "invalid_workspace_isolation",
      "label must not contain control characters",
    );
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_LABEL_LENGTH) {
    throw new ManagedPtyError(
      "invalid_workspace_isolation",
      `label must be 1..${MAX_LABEL_LENGTH} characters`,
    );
  }
  if (trimmed.includes("..")) {
    throw new ManagedPtyError("invalid_workspace_isolation", "label must not contain '..'");
  }
  return trimmed;
}

export function validateWorkspaceIsolationId(value: unknown): string {
  if (typeof value !== "string" || !WORKSPACE_ISOLATION_ID_RE.test(value)) {
    throw new ManagedPtyError(
      "invalid_workspace_isolation",
      `Invalid workspaceIsolationId: ${String(value)}`,
    );
  }
  return value;
}

export function validateWorkspaceIsolationRequest(value: unknown): WorkspaceIsolationRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ManagedPtyError(
      "invalid_workspace_isolation",
      "workspaceIsolation must be an object",
    );
  }
  const raw = value as Record<string, unknown>;
  if (!isWorkspaceIsolationMode(raw.mode)) {
    throw new ManagedPtyError(
      "invalid_workspace_isolation",
      `Unsupported workspaceIsolation.mode: ${String(raw.mode)}`,
    );
  }
  const baseRef =
    raw.baseRef !== undefined ? validateWorkspaceGitRef(raw.baseRef, "baseRef") : undefined;
  const branchName =
    raw.branchName !== undefined
      ? validateWorkspaceGitRef(raw.branchName, "branchName")
      : undefined;
  const label = raw.label !== undefined ? validateWorkspaceLabel(raw.label) : undefined;

  return {
    mode: raw.mode,
    ...(baseRef !== undefined ? { baseRef } : {}),
    ...(branchName !== undefined ? { branchName } : {}),
    ...(label !== undefined ? { label } : {}),
  };
}
