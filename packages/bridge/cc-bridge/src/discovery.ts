import type { Proc, SessionInfo } from "./types.js";

/**
 * Encode a working directory the way Claude Code names its project folder:
 * every non-alphanumeric character becomes a dash.
 *   /home/example/project -> -home-example-project
 */
export function encodeProjectDir(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

/** A session JSONL is a UUID-named .jsonl; basename (sans ext) length >= 30 filters out meta files. */
export function isSessionFile(filename: string): boolean {
  if (!filename.endsWith(".jsonl")) return false;
  const base = filename.slice(0, -".jsonl".length);
  return base.length >= 30;
}

/** True when a `~/.claude/projects` watch event names a top-level session
 * transcript (`<project>/<id>.jsonl`) the last published catalog lacks.
 * Subagent transcripts live deeper and are not catalog rows. */
export function isNewTopLevelClaudeSession(
  filename: string | Buffer | null | undefined,
  known: ReadonlySet<string>,
): boolean {
  if (!filename) return false;
  const parts = String(filename).split(/[\\/]/).filter(Boolean);
  if (parts.length !== 2) return false;
  const file = parts[1]!;
  if (!isSessionFile(file)) return false;
  return !known.has(file.slice(0, -".jsonl".length));
}

/** Identify the Claude Code CLI process (not the desktop app or unrelated procs).
 * Install layouts in the wild:
 *   - npm/pnpm: .../@anthropic-ai/claude-code/bin/claude(.exe)
 *   - native installer: ~/.local/bin/claude → ~/.local/share/claude/versions/<v>
 *   - bare `claude` via PATH
 * Matching argv0's basename (exactly "claude") keeps the desktop app
 * (".../MacOS/Claude") and lookalikes ("claudette") out. */
export function isClaudeCliCommand(command: string): boolean {
  const argv0 = command.trim().split(/\s+/)[0] ?? "";
  const base = argv0.split("/").pop() ?? "";
  if (base === "claude" || base === "claude.exe") return true;
  // Native installer's versioned binary (basename is the version number).
  if (/\/claude\/versions\/[^/]+$/.test(argv0)) return true;
  // Legacy npm path where argv0 is node and the script path follows.
  return /claude-code\/bin\/claude/.test(command);
}

/**
 * From a full process list, return only the *root* Claude CLI sessions:
 * CLI processes whose parent is not itself a CLI process. This dedups any
 * parent/child fork so one running session counts once.
 */
export function rootClaudePids(procs: Proc[]): Proc[] {
  const claude = procs.filter((p) => isClaudeCliCommand(p.command));
  const claudePidSet = new Set(claude.map((p) => p.pid));
  return claude.filter((p) => !claudePidSet.has(p.ppid));
}

/** Extract the session uuid a CLI proc was started with (`--session-id <uuid>` /
 * `--session-id=<uuid>` / `--resume <uuid>`). The official harness, a
 * provider wrapper (`--settings`), and the Nexting shell all count. */
export function sessionIdFromCommand(command: string): string | null {
  const m = command.match(
    /--(?:session-id|resume)[=\s]+([0-9a-fA-F][0-9a-fA-F-]{7,})/,
  );
  return m ? m[1] : null;
}

/** Force-mark sessions claimed by a live proc's --session-id as running.
 * Runs AFTER the per-project mtime heuristic and overrides it: an exact claim
 * beats any recency ranking. */
export function applyExactLiveIds(
  sessions: SessionInfo[],
  liveIds: Set<string>,
): SessionInfo[] {
  if (liveIds.size === 0) return sessions;
  return sessions.map((s) =>
    liveIds.has(s.sessionId) ? { ...s, status: "running" as const } : s,
  );
}

type ProjectInput = {
  cwd: string;
  projectPath: string;
  jsonls: Array<{ sessionId: string; mtime: number }>;
  /** pids of root claude procs whose cwd is this project */
  livePids: number[];
};

/** A jsonl untouched for longer than this can't be claimed "running" by the
 * mtime heuristic. Bare procs (no --session-id) aren't bound to a specific
 * jsonl, so with many parallel sessions the newest-N ranking happily marks
 * hours-old sessions as running — which also defeats the phone UI's
 * "idle sessions collapse" and renders every row. Exact --session-id claims
 * are unaffected (applyExactLiveIds runs after this and overrides). */
export const HEURISTIC_FRESH_MS = 30 * 60_000;

/**
 * mtime heuristic: with N live procs in a project, the N newest *recently
 * active* JSONLs (mtime within HEURISTIC_FRESH_MS) are "running", the rest
 * "idle". Extra procs beyond the JSONL count become virtual "pending"
 * sessions (process up, no JSONL written yet).
 */
export function computeProjectStatuses(
  input: ProjectInput,
  now: number = Date.now(),
): SessionInfo[] {
  const { cwd, projectPath, jsonls, livePids } = input;
  const n = livePids.length;
  const sorted = [...jsonls].sort((a, b) => b.mtime - a.mtime);

  const sessions: SessionInfo[] = sorted.map((j, idx) => ({
    sessionId: j.sessionId,
    projectPath,
    cwd,
    status: idx < n && now - j.mtime <= HEURISTIC_FRESH_MS ? "running" : "idle",
    source: "claude_code",
    title: null,
    nameSource: null,
    summary: null,
    lastActiveAt: new Date(j.mtime).toISOString(),
    firstMessageAt: null,
    lastAgentMessageAt: null,
    recentMessages: [],
    totalMessages: 0,
  }));

  const extra = n - jsonls.length;
  for (let i = 0; i < extra; i++) {
    const pid = livePids[jsonls.length + i] ?? livePids[i];
    sessions.push({
      sessionId: `pending-${pid}`,
      projectPath,
      cwd,
      status: "pending",
      source: "claude_code",
      title: null,
      nameSource: null,
      summary: null,
      lastActiveAt: null,
      firstMessageAt: null,
      lastAgentMessageAt: null,
      recentMessages: [],
      totalMessages: 0,
    });
  }

  return sessions;
}
