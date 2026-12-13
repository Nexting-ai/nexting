import path from "node:path";
import { filterHumanMessage, type SessionSeed } from "../snapshot.js";
import { extractApplyPatchFiles, extractShellWriteTargets } from "./attribution.js";
import {
  collectPullRequests, newSpan, parseTime, readJsonl, spansToEvents, spanWindows, stripImagePlaceholders,
  type NativeSessionRead, type NativeSpan,
} from "./common.js";

// Codex writes one rollout per thread under ~/.codex/sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl.
// Definitions used for the card:
// - A turn is a `task_started` ... `task_complete`/`turn_aborted` window started by a person: composer, queued or
//   `codex exec` prompts. Heartbeats, goals, resumed tasks and tool-driven question replies do not count; turns
//   without a known trigger (older rollouts) count when they carry a user message.
// - The human message comes from the turn's own user message, in this order of preference: `user_message`
//   events, completed `UserMessage` items, then `response_item` user text. Injected context blocks
//   (environment, AGENTS.md, user instructions, aborted-turn notices, images) are filtered out.
// - contextTokens is `last_token_usage.input_tokens` of the latest `token_count` event: the prompt size of the
//   latest model request, which already includes the cached part (`cached_input_tokens`).
// - lastActivityAt is the timestamp of the latest model output or token count.

const HUMAN_TRIGGERS = new Set(["composer", "queue", "exec"]);
const AUTOMATIC_TRIGGERS = new Set(["automation_heartbeat_scheduled", "goal", "resume_interrupted_task", "send_user_message_async_question"]);
const SHELL_TOOLS = new Set(["shell", "container.exec", "local_shell", "shell_command", "exec_command"]);
const MODEL_ITEMS = new Set(["message", "reasoning", "function_call", "custom_tool_call", "local_shell_call", "web_search_call"]);

type CodexSpan = NativeSpan & { trigger?: string; texts: { event: string[]; item: string[]; response: string[] }; sawHuman: boolean };

const shellScript = (command: unknown): string | null => {
  if (typeof command === "string") return command;
  if (!Array.isArray(command) || !command.every(c => typeof c === "string")) return null;
  const flag = command.findIndex(c => c === "-c" || c === "-lc");
  if (flag >= 0 && flag + 1 < command.length) return command[flag + 1]!;
  return command.map(c => (/^[\w./=:@%+-]+$/.test(c) ? c : `'${c.replace(/'/g, "'\\''")}'`)).join(" ");
};

const jsonArgs = (raw: unknown): Record<string, any> => {
  if (raw && typeof raw === "object") return raw as Record<string, any>;
  if (typeof raw !== "string") return {};
  try { const v = JSON.parse(raw); return v && typeof v === "object" ? v : {}; } catch { return {}; }
};

const userTexts = (content: unknown): string[] =>
  Array.isArray(content) ? content.filter(c => typeof c?.text === "string").map(c => c.text as string) : [];

/** Codex clients prepend mentioned files and IDE context; the person's own words follow the "My request" heading. */
function requestText(text: string): string {
  const marker = text.match(/^## My request(?: for Codex)?:[ \t]*$/m);
  if (marker) return text.slice(marker.index! + marker[0].length);
  return /^\s*# (?:Files mentioned by the user|Context from my IDE setup):/.test(text) ? "" : text;
}

function humanMessage(span: CodexSpan): string | null {
  const source = span.texts.event.length ? span.texts.event : span.texts.item.length ? span.texts.item : span.texts.response;
  const kept = source.map(t => filterHumanMessage(stripImagePlaceholders(requestText(t)))).filter((t): t is string => t !== null);
  return kept.length ? filterHumanMessage(kept.join(" ")) : null;
}

export async function readCodexSession(file: string, options: { computerId: string }): Promise<NativeSessionRead> {
  const idFromName = path.basename(file, ".jsonl").match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i)?.[1];
  let identityBound = !!idFromName;
  let sessionId = idFromName ?? path.basename(file, ".jsonl"), cwd = "", branch: string | undefined, model: string | undefined, firstAt: number | null = null;
  const spans: CodexSpan[] = [];
  let current: CodexSpan | null = null;
  const open = (at: number, turnId?: string, trigger?: string): CodexSpan => {
    if (current && current.endedAt === null) current.endedAt = current.lastModelAt ?? at;
    current = { ...newSpan(false, at, turnId), texts: { event: [], item: [], response: [] }, sawHuman: false, ...(trigger ? { trigger } : {}) };
    spans.push(current);
    return current;
  };
  const span = (at: number): CodexSpan => current ?? open(at);
  const shell = (s: CodexSpan, command: unknown, dir: unknown) => {
    const script = shellScript(command);
    if (!script) return;
    const base = typeof dir === "string" && dir ? dir : cwd;
    if (script.includes("*** Begin Patch")) extractApplyPatchFiles(script, base).forEach(f => s.editedFiles.add(f));
    else extractShellWriteTargets(script, base).forEach(f => s.shellFiles.add(f));
  };
  const changes = (s: CodexSpan, map: unknown) => {
    if (!map || typeof map !== "object") return;
    for (const [target, change] of Object.entries(map as Record<string, any>)) {
      s.editedFiles.add(path.posix.resolve(cwd || "/", target));
      if (typeof change?.move_path === "string" && change.move_path) s.editedFiles.add(path.posix.resolve(cwd || "/", change.move_path));
    }
  };

  for await (const r of readJsonl(file)) {
    const at = parseTime(r.timestamp);
    if (at === null) continue;
    if (firstAt === null) firstAt = at;
    const p = r.payload ?? {};
    if (r.type === "session_meta") {
      // A fork can contain the parent's metadata after its own header.
      if (typeof p.id === "string" && p.id) {
        if (identityBound && p.id !== sessionId) continue;
        sessionId = p.id;
        identityBound = true;
      }
      if (typeof p.cwd === "string" && p.cwd) cwd = p.cwd;
      if (typeof p.git?.branch === "string" && p.git.branch) branch = p.git.branch;
      continue;
    }
    if (r.type === "turn_context") {
      if (typeof p.cwd === "string" && p.cwd) cwd = p.cwd;
      if (typeof p.model === "string" && p.model) model = p.model;
      continue;
    }
    if (r.type === "event_msg") {
      if (p.type === "task_started") {
        open(at, typeof p.turn_id === "string" ? p.turn_id : undefined, p.turn_attribution?.turn_trigger);
      } else if (p.type === "task_complete" || p.type === "turn_aborted") {
        span(at).endedAt = at;
      } else if (p.type === "user_message") {
        let s = span(at);
        if (s.texts.event.length && !s.trigger) s = open(at);
        s.sawHuman = true;
        if (typeof p.message === "string") s.texts.event.push(p.message);
      } else if (p.type === "token_count") {
        const last = p.info?.last_token_usage;
        const s = span(at);
        if (last && typeof last.input_tokens === "number") { s.contextTokens = last.input_tokens; s.lastModelAt = at; }
      } else if (p.type === "exec_command_begin") {
        shell(span(at), p.command, p.cwd);
      } else if (p.type === "exec_command_end") {
        collectPullRequests([p.aggregated_output, p.stdout, p.formatted_output], span(at).pullRequests);
      } else if (p.type === "patch_apply_begin" || p.type === "patch_apply_end") {
        if (p.type === "patch_apply_begin" || p.success !== false) changes(span(at), p.changes);
      } else if (p.type === "item_completed") {
        const item = p.item ?? {}, s = span(at);
        if (item.type === "UserMessage") { s.sawHuman = true; s.texts.item.push(...userTexts(item.content)); }
        else if (item.type === "FileChange") { if (item.status !== "failed") changes(s, item.changes); }
        else if (item.type === "CommandExecution") { shell(s, item.command, item.cwd); collectPullRequests(item.aggregated_output, s.pullRequests); }
        else if (item.type === "McpToolCall") collectPullRequests(item, s.pullRequests);
      }
      continue;
    }
    if (r.type !== "response_item") continue;
    const s = span(at);
    if (p.type === "message" && p.role === "user") { s.texts.response.push(...userTexts(p.content)); continue; }
    if (MODEL_ITEMS.has(p.type) && !(p.type === "message" && p.role !== "assistant")) s.lastModelAt = at;
    if (p.type === "function_call" || p.type === "custom_tool_call") {
      const args = p.type === "function_call" ? jsonArgs(p.arguments) : {};
      const input = p.type === "custom_tool_call" ? p.input : args.input;
      collectPullRequests(p.type === "function_call" ? p.arguments : p.input, s.pullRequests);
      if (p.name === "apply_patch" && typeof input === "string") extractApplyPatchFiles(input, args.workdir || cwd).forEach(f => s.editedFiles.add(f));
      else if (SHELL_TOOLS.has(p.name)) shell(s, args.command ?? args.cmd, args.workdir);
    } else if (p.type === "local_shell_call") {
      shell(s, p.action?.command, p.action?.working_directory);
    } else if (p.type === "function_call_output" || p.type === "custom_tool_call_output") {
      collectPullRequests(p.output, s.pullRequests);
    }
  }

  for (const s of spans) {
    s.human = s.trigger !== undefined && HUMAN_TRIGGERS.has(s.trigger) ? true
      : s.trigger !== undefined && AUTOMATIC_TRIGGERS.has(s.trigger) ? false
      : s.sawHuman || humanMessage(s) !== null;
    s.humanMessage = s.human ? humanMessage(s) : null;
  }
  const workspaceDir = cwd || "/";
  const seed: SessionSeed = {
    sessionId, engine: "codex", computerId: options.computerId, workspaceDir,
    ...(branch ? { gitContext: { repoRoot: workspaceDir, branch } } : {}),
  };
  return {
    seed, firstAt: firstAt ?? 0, events: spansToEvents(sessionId, spans), turns: spanWindows(spans),
    ...(model ? { model } : {}),
  };
}
