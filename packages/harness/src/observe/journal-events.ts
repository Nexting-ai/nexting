import type { Observation } from "./types.js";

type Row = Record<string, unknown>;
type State = Observation["state"];
type Engine = "cursor" | "grok" | "kimi" | "pi" | "dsh";

function object(value: unknown): Row {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
}

function timestamp(value: unknown): number | undefined {
  const ms = typeof value === "string" ? Date.parse(value) : value;
  return typeof ms === "number" && Number.isSafeInteger(ms) && ms > 0 ? ms : undefined;
}

/** Preserve the latest request size only if all buckets are reported. */
function context(result: Observation, model: unknown, usage: unknown, keys: string[]) {
  const fields = object(usage);
  const tokens = keys.map(k => fields[k]);
  if (typeof model === "string" && /^[a-zA-Z0-9_./:-]{1,128}$/.test(model)) result.model = model;
  if (tokens.every((t): t is number => typeof t === "number" && Number.isSafeInteger(t) && t >= 0)) {
    const total = tokens.reduce((sum, t) => sum + t, 0);
    if (Number.isSafeInteger(total) && total > 0) result.contextTokens = total;
  }
}

function phase(engine: Engine, row: Row): State | undefined {
  switch (engine) {
    case "cursor":
      if (row.type === "turn_ended") return "idle";
      if (row.type === "turn_started") return "working";
      // A prompt or a partial assistant message alone proves no current turn.
      if (row.role === "user" || row.role === "assistant") return "unknown";
      break;
    case "grok": {
      if (row.type === "turn_ended") return "idle";
      if (row.type === "permission_requested" || (row.type === "phase_changed" && row.phase === "permission_prompt")) return "waiting_user";
      if (row.type === "turn_started" || row.type === "tool_started" || row.type === "permission_resolved") return "working";
      if (row.type === "phase_changed" && ["waiting_for_model", "streaming_reasoning", "streaming_text", "tool_execution"].includes(String(row.phase))) return "working";
      const params = object(row.params);
      const update = object(params.update ?? params).sessionUpdate;
      if (update === "turn_completed") return "idle";
      if (["agent_thought_chunk", "agent_message_chunk", "tool_call", "tool_call_update"].includes(String(update))) return "working";
      break;
    }
    case "kimi": {
      const type = row.type === "context.append_loop_event" ? object(row.event).type : row.type;
      if (type === "turn.ended" || type === "prompt.completed") return "idle";
      if (type === "interaction.request") return "waiting_user";
      if (["turn.prompt", "step.begin", "interaction.resolved", "llm.request", "tool.call", "content.part"].includes(String(type))) return "working";
      break;
    }
    case "pi": {
      if (row.type !== "message") break;
      const message = object(row.message);
      if (message.role === "user") return "unknown";
      if (message.role === "assistant") {
        if (message.stopReason === "toolUse") return "working";
        return ["stop", "length", "error", "aborted"].includes(String(message.stopReason)) ? "idle" : "unknown";
      }
      break;
    }
    case "dsh":
      if (row.type === "turn/end") return "idle";
      if (row.type === "turn/start" || row.type === "step/start" || row.type === "assistant/chunk") return "working";
      break;
  }
}

/** A bounded tail may start mid-turn. Never infer a total turn count from it. */
export function parseJournal(engine: Engine, sessionId: string, text: string, modifiedAt: number): Observation {
  const result: Observation = { sessionId, lastActivityAt: modifiedAt, state: "unknown", evidence: "record" };
  let found = false, lastSeq = -1;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    // A torn final record might be a terminal event. Never fall back to an older working state.
    const row = object(JSON.parse(line));
    if (row.type === "session" && (engine === "pi" || engine === "dsh")) {
      if (row.id !== sessionId) throw new Error("identity_mismatch");
      if (typeof row.cwd === "string") result.workspaceDir = row.cwd;
    }
    if (engine === "dsh" && typeof row.seq === "number") {
      if (row.seq <= lastSeq) continue;
      lastSeq = row.seq;
    }
    if (engine === "pi" && row.type === "message") {
      const m = object(row.message);
      if (m.role === "assistant") context(result, m.model, m.usage, ["input", "cacheRead", "cacheWrite"]);
    }
    if (engine === "kimi" && row.type === "usage.record" && row.usageScope !== "session") {
      context(result, row.model, row.usage, ["inputOther", "inputCacheRead", "inputCacheCreation"]);
    }
    if (engine === "dsh" && row.type === "assistant/message") {
      const data = object(row.data);
      context(result, data.model, data.usage, ["inputTokens", "cacheReadTokens", "cacheWriteTokens"]);
    }
    found = true;
    const state = phase(engine, row);
    if (!state) continue;
    const time = engine === "grok" && typeof row.timestamp_us === "number" ? Math.floor(row.timestamp_us / 1000)
      : engine === "grok" && typeof row.timestamp === "number" ? row.timestamp * 1000
      : row.ts ?? row.time ?? row.timestamp;
    result.lastActivityAt = timestamp(time) ?? modifiedAt;
    result.state = state;
    result.evidence = state === "unknown" ? "record" : "turn";
  }
  if (!found) throw new Error("empty_journal");
  return result;
}
