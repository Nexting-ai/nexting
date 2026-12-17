import { collectMentionedFiles } from "../snapshot-evidence.js";
import path from "node:path";
import { CLAUDE_1H_CACHE_TTL_MS, CLAUDE_5M_CACHE_TTL_MS, fullHumanMessage, isSyntheticSession, type SessionSeed } from "../snapshot.js";
import { extractShellWriteTargets } from "./attribution.js";
import {
  collectPullRequests, hasSpanActivity, newSpan, parseTime, readJsonl, spansToEvents, spanWindows, stripImagePlaceholders,
  type NativeCheckpoint, type NativeReadOptions, type NativeSessionRead, type NativeSpan,
} from "./common.js";

// Claude Code keeps one JSONL record file per session under ~/.claude/projects/<dir>/<sessionId>.jsonl.
// Definitions used for the card:
// - A turn is a human prompt (type "user", not meta, not a tool result, not a compact summary, origin human
//   when recorded) that reached the model before the next prompt: a main-thread request record, a model
//   response, or an interrupt of the in-flight request. Local slash commands such as /clear never reach the
//   model and never count; slash commands that do run the model (skills) count without a human message.
// - contextTokens is the prompt size of the latest main-thread model response:
//   usage.input_tokens + cache_read_input_tokens + cache_creation_input_tokens; a later compaction replaces it
//   with the recorded post-compaction size.
// - lastActivityAt is the timestamp of the latest main-thread model response (or the prompt that started a
//   still-running turn), which is what keeps the provider prompt cache warm.

const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const TURN_END_SYSTEM = new Set(["turn_duration", "stop_hook_summary"]);
const MAIN_QUERY_SOURCES = new Set(["repl_main_thread", "sdk"]);
const INTERRUPTED_RE = /^\s*\[Request interrupted by user\b/;
const ENDING_STOP = new Set(["end_turn", "stop_sequence", "max_tokens", "refusal"]);

type Block = Record<string, any>;
const blocksOf = (content: unknown): Block[] =>
  typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content.filter(b => b && typeof b === "object") : [];

function promptText(record: Record<string, any>, label?: string): { isPrompt: boolean; text: string | null; command?: true; synthetic?: boolean } {
  if (record.isMeta || record.isCompactSummary || record.isVisibleInTranscriptOnly || record.isSidechain) return { isPrompt: false, text: null };
  const kind = record.origin?.kind ?? record.turnOrigin;
  if (kind !== undefined && kind !== "human") return { isPrompt: false, text: null, synthetic: false };
  const blocks = blocksOf(record.message?.content);
  if (blocks.length === 0 || blocks.some(b => b.type === "tool_result")) return { isPrompt: false, text: null, synthetic: false };
  const raw = blocks.filter(b => b.type === "text" && typeof b.text === "string").map(b => b.text as string).join("\n").trim();
  if (/^<(?:local-command-|bash-|task-notification|system-reminder)/.test(raw) || /^\[Request interrupted\b/.test(raw)) return { isPrompt: false, text: null };
  if (/^<command-(?:name|message)>\s*\/?(?:clear|model)\s*<\/command-(?:name|message)>/iu.test(raw)) {
    return { isPrompt: false, text: null };
  }
  // A skill can use the same wrapper as a local command. Wait for model confirmation.
  if (/^<command-(?:name|message|args)\b/iu.test(raw)) return { isPrompt: true, text: null, command: true };
  const cleaned = stripImagePlaceholders(raw);
  return { isPrompt: true, text: fullHumanMessage(cleaned, label), synthetic: isSyntheticSession({ sessionId: "", humanMessage: cleaned }) };
}

export async function readClaudeCodeSession(file: string, options: NativeReadOptions): Promise<NativeSessionRead> {
  const cp = options.checkpoint;
  const confirmedOnly = !!cp || options.confirmedWritesOnly;
  let cacheTtlMs = cp?.claudeTtlMs;
  const sessionId = path.basename(file, ".jsonl");
  let sessionSynthetic = false;
  let cwd = cp?.cwd ?? "", branch = cp?.branch, firstAt: number | null = cp?.firstAt ?? null;
  const standalone = new Set<string>();
  const spans: NativeSpan[] = cp?.tail ? [cp.tail] : [];
  let current: NativeSpan | null = cp?.tail ?? null, pending: NativeCheckpoint["pending"] = cp?.pending ?? null;
  const pendingEdits = cp?.pendingEdits ?? new Map<string, string[]>();
  // A prompt becomes a turn once the model was actually asked: a main-thread request record, a model
  // response, or an interrupt notice for the in-flight request.
  const confirmPending = () => {
    if (!pending) return;
    current = newSpan(true, pending.at, pending.id);
    current.humanMessage = pending.text;
    if (pending.synthetic) current.synthetic = true;
    spans.push(current);
    pending = null;
  };
  const span = (at: number): NativeSpan => {
    if (!current) { current = newSpan(false, at); spans.push(current); }
    return current;
  };

  for await (const r of readJsonl(file, cp)) {
    if (cp && !r.isSidechain && typeof r.sessionId === "string" && r.sessionId) cp.sessionId = r.sessionId;
    const at = parseTime(r.timestamp);
    if (at !== null && firstAt === null) firstAt = at;
    if (!r.isSidechain && typeof r.cwd === "string" && r.cwd) {
      cwd = r.cwd;
      if (cp) cp.launchWorkspaceDir ??= cwd;
    }
    if (!r.isSidechain && typeof r.gitBranch === "string" && r.gitBranch) branch = r.gitBranch;
    if (r.type === "pr-link" && at !== null) {
      // A sidebar link can precede the first turn. Index it without inventing activity.
      if (!current || !hasSpanActivity(current)) {
        collectPullRequests(r.prUrl, standalone);
      } else collectPullRequests(r.prUrl, current.pullRequests);
    }

    if (r.type === "api-request" && at !== null && (r.querySource === undefined || MAIN_QUERY_SOURCES.has(r.querySource))) {
      // The request for a new prompt may be written just before the prompt itself; it only counts as
      // activity of a turn that is still running.
      confirmPending();
      const last = spans[spans.length - 1];
      if (last && last.endedAt === null) last.lastModelAt = Math.max(last.lastModelAt ?? at, at);
      continue;
    }
    if (r.type === "user" && at !== null) {
      const prompt = promptText(r, options.provenanceLabel);
      if (prompt.synthetic) sessionSynthetic = true;
      if (prompt.isPrompt) {
        if (!prompt.command || !pending || pending.command) {
          pending = { at, text: prompt.text, ...(prompt.synthetic && { synthetic: true }), ...(prompt.command ? { command: true } : {}),
            ...(typeof r.uuid === "string" ? { id: r.uuid } : {}) };
        }
        continue;
      }
      const text = blocksOf(r.message?.content).map(b => b.text ?? "").join("");
      // Local slash commands (/model, /clear, ...) answer with their own stdout and never reach the model.
      if (!r.isSidechain && /^\s*<local-command-stdout>/.test(text)) {
        if (pending?.command) pending = null;
        continue;
      }
      if (!r.isSidechain && INTERRUPTED_RE.test(text)) {
        confirmPending();
        span(at).endedAt = at;
        continue;
      }
      for (const b of blocksOf(r.message?.content)) {
        if (b.type !== "tool_result") continue;
        if (confirmedOnly && b.is_error) collectMentionedFiles(b.content, span(at));
        collectPullRequests(b.content, span(at).pullRequests);
        const files = pendingEdits.get(b.tool_use_id);
        pendingEdits.delete(b.tool_use_id);
        if (files && !b.is_error) files.forEach(f => span(at).editedFiles.add(f));
      }
    } else if (r.type === "assistant" && at !== null) {
      const msg = r.message ?? {};
      const synthetic = msg.model === "<synthetic>" || r.isApiErrorMessage;
      if (!r.isSidechain && !synthetic) confirmPending();
      const s = span(at);
      for (const b of blocksOf(msg.content)) {
        if (b.type !== "tool_use") continue;
        collectPullRequests(b.input, s.pullRequests);
        const input = b.input ?? {};
        if (EDIT_TOOLS.has(b.name)) {
          const target = input.file_path ?? input.notebook_path;
          if (typeof target === "string" && target) pendingEdits.set(b.id, [path.posix.resolve(r.cwd || cwd || "/", target)]);
        } else if (b.name === "Bash" && typeof input.command === "string") {
          const files = extractShellWriteTargets(input.command, r.cwd || cwd);
          if (confirmedOnly) pendingEdits.set(b.id, files);
          else files.forEach(f => s.shellFiles.add(f));
        }
      }
      if (r.isSidechain) continue;
      if (!synthetic) {
        s.lastModelAt = at;
        const u = msg.usage;
        if (cp && typeof msg.model === "string") cp.model = msg.model;
        if (u?.cache_creation?.ephemeral_1h_input_tokens > 0) cacheTtlMs = CLAUDE_1H_CACHE_TTL_MS;
        else if (u?.cache_creation?.ephemeral_5m_input_tokens > 0) cacheTtlMs = CLAUDE_5M_CACHE_TTL_MS;
        if (u && typeof u.input_tokens === "number") {
          s.contextTokens = u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
        }
      }
      const toolUse = blocksOf(msg.content).some(b => b.type === "tool_use") || msg.stop_reason === "tool_use";
      if (toolUse) s.endedAt = null;
      else if (synthetic || ENDING_STOP.has(msg.stop_reason)) s.endedAt = at;
    } else if (r.type === "system" && at !== null && !r.isSidechain && spans.length) {
      const last = spans[spans.length - 1]!, post = r.compactMetadata?.postTokens;
      if (TURN_END_SYSTEM.has(r.subtype)) last.endedAt = Math.max(at, last.endedAt ?? at);
      else if (r.subtype === "compact_boundary" && typeof post === "number" && Number.isFinite(post) && post >= 0) last.contextTokens = post;
    }
  }
  const tail = spans[spans.length - 1];
  if (cp) {
    Object.assign(cp, { claudeTtlMs: cacheTtlMs, cwd, branch, firstAt, pending, pendingEdits, tail });
  } else if (!confirmedOnly && tail) {
    for (const files of pendingEdits.values()) files.forEach(f => tail.editedFiles.add(f));
  }

  if (standalone.size) options.onStandalonePullRequests?.(standalone);
  options.onSpans?.(spans);
  const workspaceDir = cwd || "/";
  const seed: SessionSeed = {
    sessionId, engine: "cc", computerId: options.computerId, workspaceDir,
    ...(branch ? { gitContext: { repoRoot: workspaceDir, branch } } : {}),
    ...(sessionSynthetic || isSyntheticSession({ sessionId, workspaceDir }) ? { synthetic: true } : {}),
  };
  return { seed, ...(cacheTtlMs ? { cacheTtlMs } : {}), firstAt: firstAt ?? 0, events: spansToEvents(sessionId, spans, standalone), turns: spanWindows(spans) };
}
