import path from "node:path";
import {
  validateBoardResolveInput,
  type BoardResolveInput,
  type BoardResolveResult,
  type BoardSessionView,
} from "@nexting/managed-pty";
import { normalizeCanonicalWorkspaceRoot } from "./agent-board/session-discovery.js";
import type { ManagedPtyClient } from "./ipc-client.js";
import { boardEngineName, sessionDirectoryScope } from "./session-directory-client.js";

// Ignore fenced code, inline code and Markdown blockquotes before matching titles.
const QUOTED_TITLE_TOKEN_RE =
  /\x60\x60\x60[\s\S]*?(?:\x60\x60\x60|(?![\s\S]))|\x60[^\x60]*\x60|^\s*>.*$|「([^」\r\n]+)」|“([^”\r\n]+)”|"([^"\r\n]+)"|(?<!\w)'([^'\r\n]+)'(?!\w)/gm;

export function extractQuotedSessionTitles(text: string): string[] {
  if (typeof text !== "string" || !text) return [];
  const titles: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(QUOTED_TITLE_TOKEN_RE)) {
    const raw = match[1] ?? match[2] ?? match[3] ?? match[4];
    if (raw === undefined) continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    titles.push(trimmed);
  }
  return titles;
}

interface WorkspaceMember {
  id: string;
  engine: string;
  alias?: string;
  terminalId?: string;
}

export interface NamedSessionRequest extends Pick<BoardResolveInput, "engine" | "state" | "includeHistory"> {
  owner: { accountId: string; deviceId: string };
  /** Pass null only for a known offline host. A rejected RPC never enables fallback. */
  client: Pick<ManagedPtyClient, "boardResolve"> | null;
  title?: string;
  userText?: string;
  workspaceRoot?: string;
  grants: {
    authorizedEngines: readonly string[];
    readOnly?: boolean;
    archived?: boolean;
    workspace?: { root: string; members: readonly WorkspaceMember[] };
  };
}

export type NamedSessionResult =
  | Exclude<BoardResolveResult, { status: "resolved" }>
  | { status: "resolved"; source: "board" | "workspace_member_fallback"; target: BoardSessionView }
  | { status: "ambiguous"; reason: "multiple_quoted_titles"; titles: string[] }
  | { status: "unauthorized" | "unavailable" };

function absoluteRoot(root?: string) {
  return root && path.isAbsolute(root) ? normalizeCanonicalWorkspaceRoot(root) : undefined;
}

/** Resolve a reference only. Sending and waking still require fresh host authorization. */
export async function resolveNamedSessionTarget(request: NamedSessionRequest): Promise<NamedSessionResult> {
  const { client, owner } = request;
  const engine = request.engine === undefined ? undefined : boardEngineName(request.engine);
  const root = absoluteRoot(request.workspaceRoot ?? request.grants?.workspace?.root);
  const denied = { status: "unauthorized" } as const;
  const offline = { status: "unavailable" } as const;
  const scopeId = sessionDirectoryScope(owner.accountId, owner.deviceId);

  function authorized(target?: BoardSessionView): boolean {
    const grants = request.grants;
    if (!grants || grants.readOnly || grants.archived || engine === "") return false;
    const allowed = grants.authorizedEngines?.map(boardEngineName).filter(Boolean);
    if (!allowed?.length || (engine && !allowed.includes(engine))) return false;
    const workspace = grants.workspace;
    if ((workspace || request.workspaceRoot !== undefined) && !root) return false;
    if (workspace && root !== absoluteRoot(workspace.root)) return false;
    if (!target) return true;
    const actual = boardEngineName(target.engine ?? "");
    if (!allowed.includes(actual) || (engine && actual !== engine)) return false;
    if (root && root !== absoluteRoot(target.workspaceRoot)) return false;
    return !workspace || workspace.members.some((member) =>
      !!member.id.trim() && member.id === target.nativeSessionId &&
      boardEngineName(member.engine) === actual &&
      (!member.terminalId || !target.ptyId || member.terminalId === target.ptyId));
  }

  if (!authorized()) return denied;
  const titles = request.title === undefined
    ? extractQuotedSessionTitles(request.userText ?? "") : [request.title.trim()];
  if (titles.length > 1) return { status: "ambiguous", reason: "multiple_quoted_titles", titles };
  const title = titles[0];
  if (!title) return { status: "not_found" };
  const input = validateBoardResolveInput({
    scopeId, title, engine, state: request.state, includeHistory: request.includeHistory,
  });
  // Never resolve a different session because validation truncated the query.
  if (input.title !== title) return { status: "not_found" };

  if (client) {
    const result = await client.boardResolve(input);
    if (scopeId !== sessionDirectoryScope(request.owner.accountId, request.owner.deviceId) || !authorized()) {
      return denied;
    }
    if (result.status === "not_found") return result;
    if (result.status === "ambiguous") {
      const candidates = result.candidates.filter(authorized);
      return candidates.length ? { ...result, candidates } : denied;
    }
    if (!authorized(result.target)) return denied;
    if (result.target.displayTitle?.trim().toLowerCase() !== title.toLowerCase()) return { status: "not_found" };
    return { ...result, source: "board" };
  }

  const workspace = request.grants.workspace;
  if (!workspace || input.state === "active") return offline;
  const matches = workspace.members.filter((member) =>
    member.alias?.trim().toLowerCase() === title.toLowerCase() &&
    (!engine || boardEngineName(member.engine) === engine));
  if (!matches.length) return offline;
  const candidates = matches.map((member): BoardSessionView => ({
    handle: null, displayTitle: member.alias?.trim(), workspaceRoot: root,
    engine: boardEngineName(member.engine), nativeSessionId: member.id, ptyId: member.terminalId,
    state: "parked_historical", sessionKind: "top_level_user", isSelf: false, resumable: true,
  })).filter(authorized);
  if (!candidates.length) return denied;
  if (matches.length > 1) return { status: "ambiguous", reason: "multiple_matches", candidates };
  return { status: "resolved", source: "workspace_member_fallback", target: candidates[0]! };
}
