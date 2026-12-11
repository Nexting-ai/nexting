import type { SessionInfo, SessionStatus, TitleSource } from "./types.js";

/**
 * The shape the phone's session list already understands (key/channel/displayName/
 * updatedAt/totalTokens), extended with the Claude-Code-specific fields the
 * read-only viewer needs. The control service emits the same shape.
 */
export type GatewaySession = {
  key: string;
  channel: string;
  displayName: string;
  updatedAt: string | null;
  totalTokens: number;
  // cc extras
  status: SessionStatus;
  cwd: string;
  projectPath: string;
  totalMessages: number;
  summary: string | null;
  // Title provenance (see types.ts) — wire value is null when the bridge has no source.
  nameSource?: TitleSource | null;
};

export function toGatewaySession(s: SessionInfo): GatewaySession {
  return {
    key: s.sessionId,
    channel: "claude_code",
    displayName: s.title?.trim() ? s.title.trim() : s.sessionId.slice(0, 8),
    updatedAt: s.lastActiveAt,
    totalTokens: 0,
    status: s.status,
    cwd: s.cwd,
    projectPath: s.projectPath,
    totalMessages: s.totalMessages,
    summary: s.summary,
    nameSource: s.nameSource ?? null,
  };
}
