import { selfHostedProfileEnabled } from "./bridge-profile.js";
import fs from "node:fs";
import path from "node:path";
import { defaultHarnessSessionsDir } from "./harness-sessions.js";
import { processParentLookup } from "./pty-session-identity.js";

/** A self-hosted bridge runs the user's own Claude Code with the user's own
 * settings, login and MCP servers — exactly what running `claude` in a
 * terminal does. What it must not do is touch state the official Nexting
 * bridge (or the user's open terminal) owns: shared trust writes, copying a
 * live terminal's environment, adopting foreign terminals, or starting a
 * second Claude on a session another process is still running. */
export function claudeSelfhostProfile(env: NodeJS.ProcessEnv = process.env): boolean {
  return selfHostedProfileEnabled() || selfHostedProfileEnabled(env);
}

export const CLAUDE_SESSION_ACTIVE_ELSEWHERE = "cc_session_active_elsewhere";
export const CLAUDE_SESSION_ACTIVE_ELSEWHERE_MESSAGE =
  "这个 Claude Code 会话正在这台电脑的其他地方运行（终端或 Nexting）。请在那里继续，或先结束它再从这里继续；这里仍可查看历史。";

type LiveClaudeRecord = { pid: number; sessionId: string };
type LiveLookup = {
  sessionsDir?: string;
  isPidAlive?: (pid: number) => boolean;
  /** Parent pid lookup; defaults to one `ps` table per call. */
  parentOf?: (pid: number) => number | null;
  /** This bridge's own pid; its descendants are its own runners/terminals. */
  selfPid?: number;
};

const defaultAlive = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

/** Every live native process holding a session, whatever its kind: an
 * interactive terminal, the official bridge's `--print` runner, or ours. */
function liveClaudeRecords(opts: LiveLookup): LiveClaudeRecord[] {
  const alive = opts.isPidAlive ?? defaultAlive;
  if (opts.sessionsDir) return readLiveClaudeDirectory(opts.sessionsDir, alive);
  const defaultDir = defaultHarnessSessionsDir();
  const records = readLiveClaudeDirectory(defaultDir, alive);
  const configDir = process.env.CLAUDE_CONFIG_DIR?.trim();
  if (!configDir || !claudeSelfhostProfile()) return records;
  const nativeDir = path.resolve(configDir, "sessions");
  return nativeDir === defaultDir ? records : records.concat(readLiveClaudeDirectory(nativeDir, alive));
}

function readLiveClaudeDirectory(dir: string, alive: (pid: number) => boolean): LiveClaudeRecord[] {
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out: LiveClaudeRecord[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) as Record<string, unknown>;
      const pid = Number(rec.pid);
      const sessionId = typeof rec.sessionId === "string" ? rec.sessionId.trim() : "";
      if (Number.isInteger(pid) && pid > 0 && sessionId && alive(pid)) out.push({ pid, sessionId });
    } catch {
      // Unreadable/partial record: not evidence of an owner.
    }
  }
  return out;
}

function descendsFrom(pid: number, ancestor: number, parentOf: (pid: number) => number | null): boolean {
  let current: number | null = pid;
  for (let depth = 0; current && current > 1 && depth < 64; depth++) {
    if (current === ancestor) return true;
    current = parentOf(current);
  }
  return false;
}

/** Live pids holding `sessionId`, of any kind. */
export function liveClaudeSessionPids(sessionId: string, opts: LiveLookup = {}): number[] {
  return liveClaudeRecords(opts).filter((row) => row.sessionId === sessionId).map((row) => row.pid);
}

/** Sessions held by a live process that is not this bridge's own descendant
 * (the user's terminal, the official bridge's runner). Read the process table
 * only when the native directories report a live session. */
export function claudeSessionsActiveElsewhere(opts: LiveLookup = {}): Set<string> {
  const live = liveClaudeRecords(opts);
  if (live.length === 0) return new Set();
  const parentOf = opts.parentOf ?? processParentLookup();
  const self = opts.selfPid ?? process.pid;
  return new Set(live.filter((row) => !descendsFrom(row.pid, self, parentOf)).map((row) => row.sessionId));
}

/** The phone chooses the id of a new conversation. An id that already has a
 * transcript is an existing conversation: starting it "as new" would run a
 * second process on it and later count as proof that Nexting created it.
 * A folder that cannot be checked counts as taken. */
export function claudeTranscriptExists(sessionId: string, projects: string): boolean {
  const missing = (error: unknown) => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");
  try {
    return fs.readdirSync(projects).some((folder) => {
      try { fs.lstatSync(path.join(projects, folder, `${sessionId}.jsonl`)); return true; }
      catch (error) { return !missing(error); }
    });
  } catch (error) {
    return !missing(error);
  }
}

const EXISTING_SESSION_MUTATIONS = new Set([
  "cc_attach", "cc_send", "cc_answer", "cc_deny", "cc_set_model", "cc_interrupt",
]);

/** The session a mutation would start or drive native execution on, or null
 * when it creates a brand-new conversation / only drives an owned terminal. */
function existingSessionTarget(frame: Record<string, unknown>): string | null {
  const type = String(frame.type);
  if (type === "cc_term_start") {
    if (frame.announceAsNew === true) return null;
    return typeof frame.sessionId === "string" && frame.sessionId ? frame.sessionId : null;
  }
  if (!EXISTING_SESSION_MUTATIONS.has(type)) return null;
  return typeof frame.sessionId === "string" && frame.sessionId ? frame.sessionId : null;
}

/** Only call after authentication/decryption. In the self-hosted profile a
 * mutation on a session that another local process (not this bridge's own
 * descendant) is running settles with an exact refusal before any spawn,
 * trust, media or terminal side effect — even when this bridge also holds a
 * runner/terminal for it, so two writers never share one session. New
 * conversations and sessions only this bridge runs are unaffected. */
export function refuseSelfhostClaudeMutation(
  frame: Record<string, unknown>,
  send: (frame: Record<string, unknown>) => void,
  opts: {
    env?: NodeJS.ProcessEnv;
    /** Session ids another local process is running (see claudeSessionsActiveElsewhere). */
    activeElsewhere?: () => Set<string>;
  },
): boolean {
  if (!claudeSelfhostProfile(opts.env)) return false;
  const sessionId = existingSessionTarget(frame);
  if (!sessionId) return false;
  if (!(opts.activeElsewhere ?? (() => claudeSessionsActiveElsewhere()))().has(sessionId)) return false;
  const error = CLAUDE_SESSION_ACTIVE_ELSEWHERE;
  const event = (kind: string, payload: Record<string, unknown>) => send({ type: "cc_event", sessionId, kind, payload });
  if (frame.type === "cc_send") {
    event("send_receipt", { requestId: String(frame.requestId ?? ""), ok: false, error, safeToRetry: false });
  } else if (frame.type === "cc_answer" || frame.type === "cc_deny") {
    event("control_receipt", {
      controlRequestId: String(frame.controlRequestId ?? ""),
      ...(typeof frame.responseId === "string" ? { responseId: frame.responseId } : {}),
      ok: false, status: "rejected", error,
    });
  } else if (frame.type === "cc_interrupt") {
    event("interrupt_receipt", {
      requestId: String(frame.requestId ?? ""),
      expectedTurnId: String(frame.expectedTurnId ?? ""),
      cancelled: false, ok: false, state: "unknown", error,
    });
  }
  event("result_error", { errors: [CLAUDE_SESSION_ACTIVE_ELSEWHERE_MESSAGE],
    ...(typeof frame.requestId === "string" ? { requestId: frame.requestId } : {}) });
  if (frame.type === "cc_term_start" && typeof frame.termId === "string") {
    send({ type: "cc_term_bye", termId: frame.termId });
  }
  return true;
}
