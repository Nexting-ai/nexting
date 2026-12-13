import path from "node:path";
import { createCodexRolloutMapper } from "../lifecycle/codex.js";
import { parseTime } from "../native/common.js";
import { listFiles, profileDir, readTail, readText } from "./files.js";
import type { Observation, ObservationSource, ObserveOptions } from "./types.js";

type Row = Record<string, unknown>;
const object = (value: unknown): Row =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Row : {};

function* rows(text: string): Generator<Row> {
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    // A torn final record may be a completion. Never replay a stale start as live.
    yield object(JSON.parse(line));
  }
}

function codex(file: string, text: string): Observation | undefined {
  // A bounded tail may not include session_meta. Use only a native UUID as fallback.
  const id = file.match(/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.jsonl$/i)?.[1];
  const mapper = createCodexRolloutMapper({ computerId: "local", sessionId: id });
  let workspaceDir: string | undefined, model: string | undefined, contextTokens: number | undefined;
  let parentSessionId: string | undefined;
  let state: Observation["state"] = "unknown", turnId: string | undefined, lastActivityAt = 0;
  for (const row of rows(text)) {
    const at = parseTime(row.timestamp);
    if (at === null) continue;
    const p = object(row.payload);
    // Forks copy the parent's session_meta after their own. Keep the native identity.
    if (row.type === "session_meta" && mapper.sessionId && p.id !== mapper.sessionId) continue;
    if (row.type === "session_meta" && typeof p.parent_thread_id === "string") parentSessionId = p.parent_thread_id;
    if (row.type === "session_meta" || row.type === "turn_context") {
      if (typeof p.cwd === "string") workspaceDir = p.cwd;
      if (typeof p.model === "string") model = p.model;
    }
    if (row.type === "event_msg" && p.type === "token_count") {
      const count = object(object(p.info).last_token_usage).input_tokens;
      if (typeof count === "number") contextTokens = count;
    }
    if (p.turn_id && turnId && turnId !== p.turn_id && p.type !== "task_started") continue;
    const event = mapper.map(row);
    if (event?.type === "turn_started") {
      state = "working";
      turnId = event.turnId;
    } else if (event?.type === "waiting_user") {
      state = "waiting_user";
    } else if (event?.type === "turn_completed") {
      state = "idle";
      turnId = undefined;
    } else if (row.type === "response_item" && (p.type === "function_call" || p.type === "custom_tool_call"
      || p.type === "reasoning" || (p.type === "message" && p.role === "assistant"))) {
      // Output may resume after approval or the start marker may precede the tail.
      if (state !== "idle") state = "working";
    } else continue;
    lastActivityAt = at;
  }
  if (!mapper.sessionId || !lastActivityAt) return;
  return { sessionId: mapper.sessionId, parentSessionId, state, evidence: "turn", lastActivityAt, workspaceDir, model, contextTokens };
}

function claude(file: string, text: string): Observation | undefined {
  let state: Observation["state"] = "unknown", lastActivityAt = 0;
  let workspaceDir: string | undefined, model: string | undefined, contextTokens: number | undefined;
  for (const row of rows(text)) {
    if (row.isSidechain) continue;
    if (typeof row.cwd === "string") workspaceDir = row.cwd;
    const at = parseTime(row.timestamp);
    if (at === null) continue;
    if (row.type === "assistant") {
      const message = object(row.message), usage = object(message.usage);
      if (typeof message.model === "string" && message.model !== "<synthetic>") model = message.model;
      if (typeof usage.input_tokens === "number") {
        contextTokens = usage.input_tokens + Number(usage.cache_read_input_tokens ?? 0) + Number(usage.cache_creation_input_tokens ?? 0);
      }
      const stop = message.stop_reason;
      state = row.isApiErrorMessage || (typeof stop === "string" && stop !== "tool_use") ? "idle" : "working";
    } else if (row.type === "system" && (row.subtype === "turn_duration" || row.subtype === "stop_hook_summary")) {
      state = "idle";
    } else if (row.type === "api-request" && (!row.querySource || ["repl_main_thread", "sdk"].includes(String(row.querySource)))) {
      state = "working";
    } else continue;
    lastActivityAt = at;
  }
  if (!lastActivityAt) return;
  return { sessionId: path.basename(file, ".jsonl"), state, evidence: "turn", lastActivityAt, workspaceDir, model, contextTokens };
}

// An idle live CLI may have no transcript yet. A PID alone never proves a turn is active.
async function addClaudeRuntime(root: string, source: ObservationSource, limit: number): Promise<void> {
  const found = await listFiles(path.join(root, "sessions"), { depth: 0, match: name => /^\d+\.json$/.test(name), limit });
  if (found.truncated) source.truncated = true;
  if (found.issue && found.issue !== "not_found") source.issue = "partial";
  for (const { file } of found.files) {
    try {
      const row = object(JSON.parse(await readText(file, 64 * 1024)));
      const pid = Number(path.basename(file, ".json"));
      if (row.pid !== pid || !Number.isSafeInteger(pid) || pid <= 0 || typeof row.sessionId !== "string") continue;
      try { process.kill(pid, 0); } catch { continue; }
      const lastActivityAt = parseTime(row.statusUpdatedAt ?? row.updatedAt ?? row.startedAt);
      if (!lastActivityAt) continue;
      const state = row.status === "idle" ? "idle" : row.status === "working" || row.status === "busy" ? "working"
        : row.status === "waiting_for_input" || row.status === "waiting_user" ? "waiting_user" : "unknown";
      if (source.issue === "not_found") delete source.issue;
      source.sessions.push({ sessionId: row.sessionId, lastActivityAt, state, evidence: "runtime",
        workspaceDir: typeof row.cwd === "string" ? row.cwd : undefined });
    } catch { source.issue = "partial"; }
  }
}

export async function observeNative(engine: "cc" | "codex", options: ObserveOptions): Promise<ObservationSource> {
  const isCodex = engine === "codex";
  const root = profileDir(options.home, isCodex ? options.env.CODEX_HOME : options.env.CLAUDE_CONFIG_DIR,
    path.join(options.home, isCodex ? ".codex" : ".claude"));
  const found = await listFiles(path.join(root, isCodex ? "sessions" : "projects"), {
    depth: isCodex ? 4 : 1,
    match: name => name.endsWith(".jsonl") && name.startsWith("rollout-") === isCodex,
    limit: options.limit + 32,
  });
  const source: ObservationSource = { sessions: [], issue: found.issue, truncated: found.truncated };
  for (const { file, modifiedAt } of found.files) {
    if (source.sessions.length >= options.limit) { source.truncated = true; break; }
    try {
      const row = (isCodex ? codex : claude)(file, await readTail(file));
      if (!row) throw new Error("missing_turn");
      if (!options.exclude?.(row)) source.sessions.push(row);
    } catch {
      source.issue = "partial";
      const sessionId = path.basename(file, ".jsonl").match(/([0-9a-f]{8}(?:-[a-f0-9]{4}){3}-[0-9a-f]{12})$/i)?.[1];
      if (sessionId) {
        const unknown: Observation = { sessionId, lastActivityAt: modifiedAt, evidence: "record", state: "unknown" };
        if (!options.exclude?.(unknown)) source.sessions.push(unknown);
      }
    }
  }
  if (!isCodex) await addClaudeRuntime(root, source, options.limit);
  return source;
}
