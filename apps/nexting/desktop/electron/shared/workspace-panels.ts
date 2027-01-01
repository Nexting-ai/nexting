import type { ManagedCliEngine } from "../../../../../shared/managed-pty/src/engine-profiles";

export type WorkspaceTerminalState = "running" | "exited" | "failed";

export type WorkspaceTerminalAttachMode = "observe" | "control";

export type WorkspaceTerminalOscState =
  | "unknown"
  | "idle"
  | "working"
  | "blocked"
  | "done"
  | "error";

export type WorkspaceObservedAgent = {
  engine: ManagedCliEngine;
  nativeSessionId: string;
  verified?: boolean;
  observedAt?: number;
};

export type WorkspaceTerminalSnapshot = {
  subscriptionId?: string;
  id: string;
  cwd: string;
  shell: string;
  state: WorkspaceTerminalState;
  output: string;
  outputStart: number;
  exitCode: number | null;
  /** True when backed by the detached user-level `managed-pty-host` daemon. */
  persistent?: boolean;
  /** Explicit CLI base theme. Without an override the Agent uses the PTY's OSC defaults. */
  agentAppearance?: "light" | "dark";
  /** True when this start spawned a new process instead of reattaching. */
  created?: boolean;
  mode?: WorkspaceTerminalAttachMode;
  controllerId?: string | null;
  cols?: number;
  rows?: number;
  title?: string;
  oscState?: WorkspaceTerminalOscState;
  engine?: string;
  nativeSessionId?: string;
  observedAgent?: WorkspaceObservedAgent;
};

export type WorkspaceTerminalEvent = { subscriptionId?: string } & (
  | { id: string; kind: "disconnected"; reason: string }
  | { id: string; kind: "data"; data: string; offset: number }
  | {
      id: string;
      kind: "paint";
      data: string;
      cols: number;
      rows: number;
      offset: number;
      reason: string;
    }
  | {
      id: string;
      kind: "mode";
      mode: WorkspaceTerminalAttachMode;
      controllerId: string | null;
      reason: string;
    }
  | { id: string; kind: "resize"; cols: number; rows: number }
  | {
      id: string;
      kind: "meta";
      oscCleared?: boolean;
      title?: string;
      oscState?: WorkspaceTerminalOscState;
      nativeSessionId?: string;
      observedAgent?: WorkspaceObservedAgent;
    }
  | { id: string; kind: "exit"; exitCode: number | null; signal: string | null }
);

const LOOPBACK_HOST = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?(?:[/?#].*)?$/i;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Normalizes user-entered URLs for the embedded workspace browser.
 * Only `http:` and `https:` are permitted; all other schemes (`file:`, `javascript:`, `data:`, etc.) are rejected.
 */
export function normalizeWorkspaceBrowserUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 4096 || hasControlChar(trimmed)) return null;
  let candidate = trimmed;
  if (LOOPBACK_HOST.test(candidate)) {
    candidate = `http://${candidate}`;
  } else if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(candidate)) {
    // A bare word such as "google" is a search, not the host https://google/.
    if (!/^[^/?#]*\./.test(candidate)) return null;
    candidate = `https://${candidate}`;
  }
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!parsed.hostname) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Strips terminal capability query replies accidentally emitted by a browser
 * xterm.js viewer (e.g. DA1/DA2/CPR/DECRQM/XTVERSION/OSC 10,11). Only the
 * host-side Headless VT answers terminal probes so multi-client viewing never
 * injects garbled reply bytes into a running Agent TUI.
 */
const ESC = "\x1b";
const BEL = "\x07";
const VIEWER_QUERY_REPLY_RE = new RegExp(
  `${ESC}\\[\\?[0-9;]*c|${ESC}\\[>[0-9;]*c|${ESC}\\[[0-9]+;[0-9]+R|${ESC}\\[\\??[0-9]+;[0-9]+\\$y|${ESC}\\[\\?997;[12]n|${ESC}P>\\|[^${ESC}]*${ESC}\\\\|${ESC}\\]1[01];rgb:[^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`,
  "g",
);

export function stripViewerQueryReplies(input: string): string {
  if (!input || !input.includes("\x1b")) return input;
  return input.replace(VIEWER_QUERY_REPLY_RE, "");
}
