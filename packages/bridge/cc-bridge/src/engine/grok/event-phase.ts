import path from "node:path";
import type { GrokActivity, GrokDiskSession, GrokWorkPhase } from "./occupancy.js";
import { readUtf8Tail } from "./turn-activity.js";

export type GrokEventPhase = {
  activity: GrokActivity;
  workPhase?: GrokWorkPhase;
  tuiPhase?: string;
  tuiLabel?: string;
  phaseStartedAt?: string;
  turnStartedAt?: string;
  turnEndedAt?: string;
  /** Latest always-approve bit Grok logged (`turn_started` / `yolo_toggled`). */
  yolo?: { enabled: boolean; atMs: number };
};

const PHASE_TO_WORK: Record<string, GrokWorkPhase> = {
  waiting_for_model: "responding",
  streaming_reasoning: "thinking",
  streaming_text: "responding",
  tool_execution: "working",
  permission_prompt: "working",
};

export function grokTuiStatusLabel(workPhase?: string | null): string | null {
  switch (workPhase) {
    case "preparing":
      return "Preparing";
    case "thinking":
      return "Thinking";
    case "responding":
      return "Waiting for response";
    case "working":
      return "Working";
    default:
      return null;
  }
}

/** Official TUI ∴ / Ghostty copy. Do not invent a third vocabulary. */
export function grokTuiStatusLine(
  tuiPhase?: string | null,
  toolName?: string | null,
  retry?: { attempt: number; max: number } | null,
): string | null {
  if (retry && retry.attempt > 0) {
    return `Retrying (${retry.attempt}/${retry.max || retry.attempt})`;
  }
  switch (tuiPhase) {
    case "waiting_for_model":
      return "Waiting for response";
    case "streaming_reasoning":
      return "Thinking";
    case "streaming_text":
      return "Responding";
    case "tool_execution": {
      const tool = toolName?.trim();
      return tool ? `Running: ${tool}` : "Running tool";
    }
    case "permission_prompt":
      return "Action Required";
    default:
      return null;
  }
}

export function grokEventActivity(eventsJsonl: string): GrokEventPhase {
  let activity: GrokActivity = "idle";
  let workPhase: GrokWorkPhase | undefined;
  let phaseStartedAt: string | undefined;
  let turnStartedAt: string | undefined;
  let turnEndedAt: string | undefined;
  let currentPhase: string | undefined;
  let lastTool: string | undefined;
  let retry: { attempt: number; max: number } | undefined;
  let yolo: { enabled: boolean; atMs: number } | undefined;

  for (const line of eventsJsonl.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    const type = String(rec.type ?? "").trim();
    const ts = typeof rec.ts === "string" ? rec.ts : undefined;
    const yoloBit =
      type === "yolo_toggled" ? rec.enabled
        : type === "turn_started" ? rec.yolo_mode
          : undefined;
    if (typeof yoloBit === "boolean") {
      const atMs = ts ? Date.parse(ts) : NaN;
      if (Number.isFinite(atMs)) yolo = { enabled: yoloBit, atMs };
    }
    if (type === "turn_started") {
      activity = "working";
      turnStartedAt = ts ?? turnStartedAt;
      turnEndedAt = undefined;
      continue;
    }
    if (type === "turn_ended") {
      activity = "idle";
      turnEndedAt = ts;
      workPhase = undefined;
      phaseStartedAt = undefined;
      currentPhase = undefined;
      lastTool = undefined;
      retry = undefined;
      continue;
    }
    if (type === "tool_started") {
      const name = String(rec.tool_name ?? rec.toolName ?? "").trim();
      if (name) lastTool = name;
      continue;
    }
    if (type === "phase_changed") {
      const phase = String(rec.phase ?? "").trim();
      const mapped = PHASE_TO_WORK[phase];
      if (!mapped) continue;
      activity = "working";
      if (phase !== currentPhase) {
        currentPhase = phase;
        workPhase = mapped;
        phaseStartedAt = ts ?? phaseStartedAt;
      }
    }
  }

  if (activity === "idle") {
    return {
      activity: "idle",
      ...(turnEndedAt ? { turnEndedAt } : {}),
      ...(yolo ? { yolo } : {}),
    };
  }
  const tuiLabel = grokTuiStatusLine(currentPhase, lastTool, retry ?? null);
  return {
    activity,
    ...(workPhase ? { workPhase } : {}),
    ...(currentPhase ? { tuiPhase: currentPhase } : {}),
    ...(tuiLabel ? { tuiLabel } : {}),
    ...(phaseStartedAt ? { phaseStartedAt } : {}),
    ...(turnStartedAt ? { turnStartedAt } : {}),
    ...(yolo ? { yolo } : {}),
  };
}

export function grokEventActivityFromDisk(input: {
  disk: GrokDiskSession[];
  sessionRoot: string;
  onlySessionIds: Iterable<string>;
  readTail?: (filePath: string) => string;
  /** Receives each session's latest yolo bit without widening the result. */
  yoloOut?: Record<string, { enabled: boolean; atMs: number }>;
}): Record<string, GrokEventPhase> {
  const wanted = new Set(input.onlySessionIds);
  const readTail = input.readTail ?? ((filePath) => readUtf8Tail(filePath));
  const out: Record<string, GrokEventPhase> = {};
  for (const row of input.disk) {
    if (!wanted.has(row.sessionId)) continue;
    const filePath = path.join(
      input.sessionRoot,
      encodeURIComponent(row.cwd),
      row.sessionId,
      "events.jsonl",
    );
    try {
      const state = grokEventActivity(readTail(filePath));
      if (state.yolo && input.yoloOut) input.yoloOut[row.sessionId] = state.yolo;
      if (state.activity !== "working") {
        if (state.turnEndedAt) out[row.sessionId] = state;
        continue;
      }
      const updatesPath = path.join(
        input.sessionRoot,
        encodeURIComponent(row.cwd),
        row.sessionId,
        "updates.jsonl",
      );
      try {
        const retry = grokRetryFromUpdates(readTail(updatesPath));
        if (retry) {
          const label = grokTuiStatusLine(state.tuiPhase, null, retry);
          if (label) state.tuiLabel = label;
        }
      } catch {
        /* updates tail is optional */
      }
      out[row.sessionId] = state;
    } catch {
      /* missing log stays unknown */
    }
  }
  return out;
}

export function grokRetryFromUpdates(
  updatesJsonl: string,
): { attempt: number; max: number } | null {
  const lines = updatesJsonl.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim();
    if (!line) continue;
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const params = (rec.params ?? {}) as Record<string, unknown>;
    const update = (params.update ?? params) as Record<string, unknown>;
    const kind = String(update.sessionUpdate ?? "").trim();
    if (kind === "turn_completed") return null;
    if (kind !== "retry_state") continue;
    const type = String(update.type ?? "").trim();
    if (type !== "retrying") return null;
    const attempt = Number(update.attempt);
    const max = Number(update.max_retries ?? update.maxRetries);
    if (!Number.isFinite(attempt) || attempt <= 0) return null;
    return { attempt, max: Number.isFinite(max) && max > 0 ? max : attempt };
  }
  return null;
}

export function grokEventsPath(
  sessionRoot: string,
  cwd: string,
  sessionId: string,
): string {
  return path.join(
    sessionRoot,
    encodeURIComponent(cwd),
    sessionId,
    "events.jsonl",
  );
}
